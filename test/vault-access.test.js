import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { createVault } from '../src/vault/vault.js';
import { newKey, parseKey } from '../src/vault/crypto.js';
import { POSIX, assertMode } from './helpers/perms.mjs';

const MIGRATIONS = fileURLToPath(new URL('../src/vault/migrations', import.meta.url));
const SECRET = 'cliente-secreto-muy-largo-123';
const clock = (start = 1_800_000_000_000) => { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; };

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    const call = { url, init, body: init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : null };
    calls.push(call);
    const r = await handler(call);
    return { ok: r.status < 400, status: r.status, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})) };
  };
  f.calls = calls;
  return f;
}
function mem({ fetch, publicUrl = '', env = {}, c = clock() } = {}) {
  const db = openDb(':memory:');
  migrate(db, MIGRATIONS);
  return { db, c, vault: createVault({ db, key: parseKey(newKey()), env, now: c.now, fetch, publicUrl }) };
}
const base = { scope: 'project', project_id: 'p1' };
const run = (v, o = {}) => v.resolveForRun({ projectId: 'p1', agentId: 'redes', mode: 'plan', ...o });
const ed = generateKeyPairSync('ed25519').privateKey;
const PEM = ed.export({ type: 'pkcs8', format: 'pem' });
const ENCPEM = ed.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'frase-de-paso-1' });
const KNOWN = 'srv.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';

function opensshKey(cipher = 'none') {
  const raw = Buffer.from(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url');
  const s = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const pub = Buffer.concat([s(Buffer.from('ssh-ed25519')), s(raw)]);
  const blob = Buffer.concat([Buffer.from('openssh-key-v1\0', 'latin1'), s(Buffer.from(cipher)), s(Buffer.from(cipher === 'none' ? 'none' : 'bcrypt')), s(Buffer.alloc(0)), Buffer.from([0, 0, 0, 1]), s(pub), s(Buffer.alloc(64, 7))]);
  return { pem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${blob.toString('base64').match(/.{1,70}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----`, fingerprint: `SHA256:${createHash('sha256').update(pub).digest('base64').replace(/=+$/, '')}` };
}

// ================================================================ SSH

test('SSH con clave: servidor, usuario, puerto y known_hosts; la clave y la lista de huellas llegan como ficheros 0600 y los argumentos exigen verificar la huella', () => {
  const { vault } = mem();
  vault.create({ name: 'ssh-sede', type: 'ssh', ...base, fields: { private_key: PEM, passphrase: 'frase-de-paso-1' }, params: { host: 'srv.example.com', port: '2222', username: 'deploy', known_hosts: KNOWN } });
  const r = run(vault);
  assert.equal(r.env.SSH_SEDE_HOST, 'srv.example.com');
  assert.equal(r.env.SSH_SEDE_PORT, '2222');
  assert.equal(r.env.SSH_SEDE_USER, 'deploy');
  assert.equal(r.env.SSH_SEDE_PASSPHRASE, 'frase-de-paso-1');
  const key = r.env.SSH_SEDE_PRIVATE_KEY;
  const hosts = r.env.SSH_SEDE_KNOWN_HOSTS;
  assert.equal(readFileSync(key, 'utf8').trim(), PEM.trim());
  assert.equal(readFileSync(hosts, 'utf8').trim(), KNOWN);
  assertMode(key, 0o600);
  assertMode(hosts, 0o600);
  const args = r.env.SSH_SEDE_SSH_ARGS;
  assert.ok(args.includes(`-i ${key}`) && args.includes('IdentitiesOnly=yes') && args.includes('BatchMode=yes'));
  assert.ok(args.includes(`UserKnownHostsFile=${hosts}`) && args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.endsWith('-p 2222 deploy@srv.example.com'));
  assert.match(r.used[0].hint, /^ssh \$SSH_SEDE_SSH_ARGS/);
  assert.deepEqual(r.used[0].file_env.sort(), ['SSH_SEDE_KNOWN_HOSTS', 'SSH_SEDE_PRIVATE_KEY']);
  // el servidor y el usuario no son secretos: no se tapan; la clave y la frase si
  const out = r.redact(`conectando a srv.example.com como deploy con ${PEM.split('\n')[1]} y frase-de-paso-1`);
  assert.match(out, /srv\.example\.com como deploy/);
  assert.ok(!out.includes('frase-de-paso-1') && !out.includes(PEM.split('\n')[1]));
  r.cleanup();
});

test('SSH sin known_hosts avisa y acepta la huella la primera vez; con contrasena no usa clave; y el tipo anterior ssh_key sigue funcionando', () => {
  const { vault } = mem();
  vault.create({ name: 'ssh-pass', type: 'ssh', ...base, fields: { password: 'contrasena-ssh-123' }, params: { host: '10.0.0.5', username: 'admin' } });
  const r = run(vault);
  assert.equal(r.env.SSH_PASS_PASSWORD, 'contrasena-ssh-123');
  assert.ok(!('SSH_PASS_PRIVATE_KEY' in r.env));
  assert.ok(r.env.SSH_PASS_SSH_ARGS.includes('StrictHostKeyChecking=accept-new'));
  assert.ok(!r.env.SSH_PASS_SSH_ARGS.includes(' -i '));
  assert.match(r.used[0].hint, /acceso con contrase[nñ]a/);
  vault.create({ name: 'ssh-vieja', type: 'ssh_key', ...base, fields: { private_key: PEM } });
  assert.ok(existsSync(run(vault).env.SSH_VIEJA));
});

test('SSH: se rechazan servidores, usuarios y puertos que permitirian inyectar opciones en la linea de comandos', () => {
  const { vault } = mem();
  const mk = (params, fields = { private_key: PEM }) => vault.create({ name: 'ssh-x', type: 'ssh', ...base, fields, params });
  assert.throws(() => mk({ host: 'srv.example.com; rm -rf /', username: 'deploy' }), /host no valido/);
  assert.throws(() => mk({ host: '-oProxyCommand=evil', username: 'deploy' }), /host no v[aá]lido/);
  assert.throws(() => mk({ host: 'srv example.com', username: 'deploy' }), /host no v[aá]lido/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'root -o Foo=1' }), /username no v[aá]lido/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'a$(id)' }), /username no v[aá]lido/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy', port: '22; ls' }), /entre 1 y 65535/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy', port: '70000' }), /entre 1 y 65535/);
  assert.throws(() => mk({ username: 'deploy' }), /necesita el par[aá]metro host/);
  assert.throws(() => mk({ host: 'srv.example.com' }), /necesita el par[aá]metro username/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy', extra: 'x' }), /Par[aá]metro no reconocido/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy' }, {}), /necesita el campo private_key/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy' }, { password: 'solo-password-123', passphrase: 'frase-de-paso-1' }), /frase de paso solo tiene sentido/);
  assert.throws(() => mk({ host: 'srv.example.com', username: 'deploy' }, { private_key: PEM, otra: 'cosa-larga-123' }), /no admite el campo otra/);
  assert.throws(() => vault.create({ name: 'ssh-env', type: 'ssh', ...base, fields: { private_key: PEM }, params: { host: 'a.example.com', username: 'u' }, env_map: [{ env: 'X_VAR', field: 'private_key' }] }), /se generan solas/);
});

// ================================================================ HTTP / web (HTML)

test('HTTP Basic: usuario (parametro) y contrasena (secreto), con la cabecera ya calculada, y todo lo derivado se tapa', () => {
  const { vault } = mem();
  vault.create({ name: 'panel-web', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'soporte', url: 'https://panel.example.com/api' } });
  const r = run(vault);
  const header = `Basic ${Buffer.from('soporte:clave-del-panel-1234').toString('base64')}`;
  assert.equal(r.env.PANEL_WEB_AUTH_HEADER, header);
  assert.equal(r.env.PANEL_WEB_USERNAME, 'soporte');
  assert.equal(r.env.PANEL_WEB_PASSWORD, 'clave-del-panel-1234');
  assert.equal(r.env.PANEL_WEB_URL, 'https://panel.example.com/api');
  assert.match(r.used[0].hint, /curl -H "Authorization: \$PANEL_WEB_AUTH_HEADER"/);
  for (const leaked of ['clave-del-panel-1234', header, Buffer.from('soporte:clave-del-panel-1234').toString('base64')]) assert.ok(!r.redact(`x ${leaked} y`).includes(leaked), leaked);
  assert.throws(() => vault.create({ name: 'b1', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'a:b' } }), /no puede contener/);
  assert.throws(() => vault.create({ name: 'b2', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'u', url: 'http://169.254.169.254/x' } }), /no esta permitido/);
  assert.throws(() => vault.create({ name: 'b3', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: {} }), /necesita el par[aá]metro username/);
});

test('API key: cabecera y esquema configurables (Authorization: Bearer por defecto, X-Api-Key sin esquema, Token...)', () => {
  const { vault } = mem();
  vault.create({ name: 'api-uno', type: 'api_key', ...base, fields: { key: 'sk_live_abcdefghijkl' } });
  vault.create({ name: 'api-dos', type: 'api_key', ...base, fields: { key: 'xkey-0123456789abc' }, params: { header: 'X-Api-Key' } });
  vault.create({ name: 'api-tres', type: 'api_key', ...base, fields: { key: 'tok-9876543210zyx' }, params: { header: 'Authorization', scheme: 'Token' } });
  const r = run(vault);
  assert.equal(r.env.API_UNO_AUTH_HEADER, 'Bearer sk_live_abcdefghijkl');
  assert.equal(r.env.API_UNO_AUTH_HEADER_NAME, 'Authorization');
  assert.equal(r.env.API_DOS_AUTH_HEADER, 'xkey-0123456789abc');
  assert.equal(r.env.API_DOS_AUTH_HEADER_NAME, 'X-Api-Key');
  assert.equal(r.env.API_TRES_AUTH_HEADER, 'Token tok-9876543210zyx');
  assert.ok(!r.redact('Authorization: Bearer sk_live_abcdefghijkl').includes('sk_live'));
  assert.throws(() => vault.create({ name: 'api-mal', type: 'api_key', ...base, fields: { key: 'sk_live_abcdefghijkl' }, params: { header: 'X Mal: cabecera' } }), /header no v[aá]lido/);
  assert.throws(() => vault.create({ name: 'api-mal2', type: 'api_key', ...base, fields: { key: 'sk_live_abcdefghijkl' }, params: { scheme: 'Bearer token' } }), /scheme no v[aá]lido/);
});

test('login web (formulario HTML): direccion, usuario y nombres de los campos del formulario; la contrasena es el unico secreto', () => {
  const { vault } = mem();
  vault.create({ name: 'intranet', type: 'web_login', ...base, fields: { password: 'clave-intranet-123' }, params: { login_url: 'https://intranet.example.com/login', username: 'tecnico', username_field: 'email' } });
  const r = run(vault);
  assert.equal(r.env.INTRANET_LOGIN_URL, 'https://intranet.example.com/login');
  assert.equal(r.env.INTRANET_USERNAME, 'tecnico');
  assert.equal(r.env.INTRANET_USERNAME_FIELD, 'email');
  assert.equal(r.env.INTRANET_PASSWORD_FIELD, 'password', 'por defecto');
  assert.equal(r.env.INTRANET_PASSWORD, 'clave-intranet-123');
  assert.match(r.used[0].hint, /inicia sesi[oó]n en \$INTRANET_LOGIN_URL/);
  assert.ok(r.redact('tecnico entro con clave-intranet-123').startsWith('tecnico entro con [secreto:intranet]'));
  for (const bad of ['ftp://x.example.com/login', 'http://169.254.169.254/login', 'esto no es una url']) {
    assert.throws(() => vault.create({ name: 'w-x', type: 'web_login', ...base, fields: { password: 'clave-intranet-123' }, params: { login_url: bad, username: 'u' } }), /login_url/);
  }
  assert.throws(() => vault.create({ name: 'w-y', type: 'web_login', ...base, fields: { password: 'clave-intranet-123' }, params: { login_url: 'https://x.example.com', username: 'u', password_field: 'a b' } }), /password_field no valido/);
});

// ================================================================ OAuth

const tokenServer = (extra = {}) => {
  let n = 0;
  return fakeFetch(async (call) => {
    n += 1;
    if (extra.fail) return { status: extra.fail, body: { error: 'invalid_client', error_description: `el secreto ${SECRET} es incorrecto` } };
    if (extra.refresh && call.body?.grant_type === 'refresh_token') return { status: 200, body: { access_token: `access-token-${n}-abcdef`, expires_in: 3600, refresh_token: `refresh-rotado-${n}-xyz` } };
    return { status: 200, body: { access_token: `access-token-${n}-abcdef`, expires_in: 3600, scope: 'User.Read' } };
  });
};
const oauth = (extra = {}, fields = { client_id: 'id-de-cliente-123', client_secret: SECRET }) => ({
  name: 'graph', type: 'oauth_client', ...base, fields,
  params: { token_url: 'https://login.example.com/oauth2/token', scopes: 'https://graph.example.com/.default', ...extra },
});

test('OAuth (credenciales de cliente): el agente recibe un TOKEN de corta duracion, no el secreto del cliente; se reutiliza y se renueva solo', async () => {
  const f = tokenServer();
  const { vault, c } = mem({ fetch: f });
  vault.create(oauth());
  const ctx = { projectId: 'p1', agentId: 'redes', mode: 'plan' };
  const r1 = await vault.forRun(ctx);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://login.example.com/oauth2/token');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.match(f.calls[0].init.headers['content-type'], /x-www-form-urlencoded/);
  assert.deepEqual(f.calls[0].body, { grant_type: 'client_credentials', scope: 'https://graph.example.com/.default', client_id: 'id-de-cliente-123', client_secret: SECRET });
  assert.equal(r1.env.GRAPH_ACCESS_TOKEN, 'access-token-1-abcdef');
  assert.equal(r1.env.GRAPH_AUTH_HEADER, 'Bearer access-token-1-abcdef');
  assert.ok(Date.parse(r1.env.GRAPH_TOKEN_EXPIRES_AT) > c.now());
  assert.ok(!Object.values(r1.env).includes(SECRET) && !('GRAPH_CLIENT_SECRET' in r1.env), 'el secreto del cliente no sale del vault');
  assert.match(r1.used[0].hint, /token de corta duraci[oó]n/);
  assert.ok(!r1.redact('Bearer access-token-1-abcdef y ' + SECRET).match(/access-token-1|cliente-secreto/));
  await vault.forRun(ctx);
  assert.equal(f.calls.length, 1, 'se reutiliza mientras sea valido');
  c.advance(3600 * 1000 - 30_000); // quedan 30 s: dentro del margen de renovacion
  const r3 = await vault.forRun(ctx);
  assert.equal(f.calls.length, 2, 'se renueva antes de caducar');
  assert.equal(r3.env.GRAPH_ACCESS_TOKEN, 'access-token-2-abcdef');
  assert.ok(vault.auditLog({ action: 'token_issued' }).length >= 2);
  assert.ok(!JSON.stringify(vault.auditLog({ limit: 500 })).includes('access-token'), 'el registro no lleva tokens');
});

test('OAuth: varias ejecuciones a la vez piden un solo token; rotar el secreto del cliente invalida el token guardado', async () => {
  const f = tokenServer();
  const { vault } = mem({ fetch: f });
  const id = vault.create(oauth());
  const ctx = { projectId: 'p1', agentId: 'redes', mode: 'plan' };
  await Promise.all([vault.forRun(ctx), vault.forRun(ctx), vault.forRun(ctx)]);
  assert.equal(f.calls.length, 1, 'una sola peticion');
  vault.setValue(id, { client_secret: 'secreto-rotado-del-cliente-1' }, { actor: 'user:ana' });
  const r = await vault.forRun(ctx);
  assert.equal(f.calls.length, 2, 'con el secreto nuevo se pide un token nuevo');
  assert.equal(f.calls[1].body.client_secret, 'secreto-rotado-del-cliente-1');
  assert.equal(r.env.GRAPH_ACCESS_TOKEN, 'access-token-2-abcdef');
});

test('OAuth: modos de entrega (token, cliente, ambos), autenticacion Basic del cliente y cliente publico', async () => {
  const f = tokenServer();
  const { vault } = mem({ fetch: f });
  vault.create(oauth({ inject: 'both' }));
  const both = await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(both.env.GRAPH_CLIENT_SECRET, SECRET);
  assert.equal(both.env.GRAPH_CLIENT_ID, 'id-de-cliente-123');
  assert.ok(both.env.GRAPH_ACCESS_TOKEN);
  // solo cliente: sin token_url no se pide nada (comportamiento anterior)
  const f2 = tokenServer();
  const m2 = mem({ fetch: f2 });
  m2.vault.create({ name: 'legado', type: 'oauth_client', ...base, fields: { client_id: 'id-de-cliente-123', client_secret: SECRET } });
  const legacy = await m2.vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(f2.calls.length, 0);
  assert.equal(legacy.env.LEGADO_CLIENT_SECRET, SECRET);
  // Basic: el secreto va en la cabecera y no en el cuerpo
  const f3 = tokenServer();
  const m3 = mem({ fetch: f3 });
  m3.vault.create(oauth({ client_auth: 'basic' }));
  await m3.vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(f3.calls[0].init.headers.authorization, `Basic ${Buffer.from(`${encodeURIComponent('id-de-cliente-123')}:${encodeURIComponent(SECRET)}`).toString('base64')}`);
  assert.equal(f3.calls[0].body.client_secret, undefined);
  // cliente publico (sin secreto)
  const m4 = mem({ fetch: tokenServer() });
  m4.vault.create(oauth({ public_client: 'true' }, { client_id: 'id-de-cliente-123' }));
  assert.ok((await m4.vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' })).env.GRAPH_ACCESS_TOKEN);
  assert.throws(() => mem().vault.create(oauth({}, { client_id: 'id-de-cliente-123' })), /necesita el campo client_secret/);
});

test('OAuth: si el proveedor falla no se entrega nada, se informa sin filtrar lo que devuelva y se reintenta despues', async () => {
  const bad = tokenServer({ fail: 401 });
  const { vault } = mem({ fetch: bad });
  vault.create(oauth());
  const r = await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.deepEqual(r.used, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /rechazo la petici[oó]n \(invalid_client\)/);
  assert.ok(!r.errors[0].error.includes(SECRET) && !r.errors[0].error.includes('incorrecto'), 'no se repite la descripcion del proveedor');
  assert.ok(!('GRAPH_ACCESS_TOKEN' in r.env));
  assert.equal(vault.auditLog({ action: 'token_error' }).length, 1);
  assert.ok(!JSON.stringify(vault.auditLog({ limit: 500 })).includes(SECRET));
  await vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.equal(bad.calls.length, 2, 'se vuelve a intentar en la siguiente ejecucion');
  // red caida
  const down = mem({ fetch: async () => { throw new Error(`ECONNREFUSED con ${SECRET}`); } });
  down.vault.create(oauth());
  const d = await down.vault.forRun({ projectId: 'p1', agentId: 'a', mode: 'plan' });
  assert.match(d.errors[0].error, /error de red/);
  assert.ok(!d.errors[0].error.includes(SECRET));
});

test('OAuth: la direccion de tokens debe ser https (o local) y no puede apuntar a metadatos de nube', () => {
  const { vault } = mem();
  assert.throws(() => vault.create(oauth({ token_url: 'http://login.example.com/token' })), /debe ser https/);
  assert.throws(() => vault.create(oauth({ token_url: 'https://169.254.169.254/token' })), /no esta permitido/);
  assert.throws(() => vault.create(oauth({ grant: 'raro' })), /grant debe ser/);
  assert.throws(() => vault.create(oauth({ inject: 'todo' })), /inject debe ser/);
  assert.throws(() => vault.create({ name: 'sin-url', type: 'oauth_client', ...base, fields: { client_id: 'id-de-cliente-123', client_secret: SECRET }, params: { inject: 'token' } }), /necesita token_url/);
  vault.create(oauth({ token_url: 'http://127.0.0.1:9999/token' }, undefined) && { ...oauth({ token_url: 'http://127.0.0.1:9999/token' }), name: 'local' });
});

test('OAuth con refresh token: se canjea por tokens y, si el proveedor lo rota, el nuevo se guarda como version nueva', async () => {
  const f = tokenServer({ refresh: true });
  const { vault, c } = mem({ fetch: f, env: { TEAMIT_VAULT_ALLOW_REVEAL: '1' } });
  const id = vault.create(oauth({ grant: 'refresh_token' }, { client_id: 'id-de-cliente-123', client_secret: SECRET, refresh_token: 'refresh-inicial-abcdef' }));
  const ctx = { projectId: 'p1', agentId: 'a', mode: 'plan' };
  const r = await vault.forRun(ctx);
  assert.equal(f.calls[0].body.grant_type, 'refresh_token');
  assert.equal(f.calls[0].body.refresh_token, 'refresh-inicial-abcdef');
  assert.equal(r.env.GRAPH_ACCESS_TOKEN, 'access-token-1-abcdef');
  assert.ok(!Object.values(r.env).includes('refresh-inicial-abcdef'), 'el refresh token nunca sale del vault');
  assert.equal(vault.get(id).version, 2, 'el refresh token rotado se guardo');
  assert.equal(vault.reveal(id, 'user:ana', 'comprobar la rotacion').refresh_token, 'refresh-rotado-1-xyz');
  c.advance(2 * 3600 * 1000);
  await vault.forRun(ctx);
  assert.equal(f.calls[1].body.refresh_token, 'refresh-rotado-1-xyz', 'la siguiente vez usa el refresh token nuevo');
  assert.ok(!r.redact('rt refresh-rotado-1-xyz').includes('refresh-rotado'), 'el refresh token vigente se tapa');
  assert.throws(() => mem().vault.create(oauth({ grant: 'refresh_token' })), /necesita el campo refresh_token/);
});

test('OAuth con consentimiento (authorization code + PKCE): inicio, vuelta del proveedor, canje del codigo y guardado cifrado del refresh token', async () => {
  const f = fakeFetch(async (call) => {
    if (call.body.grant_type === 'authorization_code') return { status: 200, body: { access_token: 'access-delegado-abcdef', expires_in: 3600, refresh_token: 'refresh-delegado-xyz-1' } };
    return { status: 200, body: { access_token: 'access-refrescado-abcdef', expires_in: 3600 } };
  });
  const { vault, c } = mem({ fetch: f, publicUrl: 'https://teamit.example.com', env: { TEAMIT_VAULT_ALLOW_REVEAL: '1' } });
  const id = vault.create(oauth({ grant: 'authorization_code', auth_url: 'https://login.example.com/authorize', auth_params: 'access_type=offline&prompt=consent' }));
  assert.equal(vault.get(id).authorization, 'pending');
  const ctx = { projectId: 'p1', agentId: 'a', mode: 'plan' };
  const pending = await vault.forRun(ctx);
  assert.match(pending.errors[0].error, /Pendiente de autorizar/);
  assert.equal(f.calls.length, 0);

  const { url, redirect_uri } = vault.oauthStart(id, 'user:ana');
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://login.example.com/authorize');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), 'id-de-cliente-123');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://teamit.example.com/api/vault/oauth/callback');
  assert.equal(redirect_uri, u.searchParams.get('redirect_uri'));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('scope'), 'https://graph.example.com/.default');
  assert.ok(!url.includes(SECRET), 'el secreto del cliente no va en la direccion');
  const state = u.searchParams.get('state');

  await assert.rejects(vault.oauthCallback({ state: 'inventado', code: 'abcd1234' }), /no es valida o ha caducado/);
  const ok = await vault.oauthCallback({ state, code: 'codigo-de-un-solo-uso' });
  assert.equal(ok.name, 'graph');
  const ex = f.calls[0].body;
  assert.equal(ex.grant_type, 'authorization_code');
  assert.equal(ex.code, 'codigo-de-un-solo-uso');
  assert.equal(ex.redirect_uri, redirect_uri);
  assert.equal(createHash('sha256').update(ex.code_verifier).digest('base64url'), u.searchParams.get('code_challenge'), 'PKCE: el verificador corresponde al desafio');
  assert.equal(vault.get(id).authorization, 'authorized');
  assert.equal(vault.reveal(id, 'user:ana', 'comprobar el guardado').refresh_token, 'refresh-delegado-xyz-1');
  const r = await vault.forRun(ctx);
  assert.equal(r.env.GRAPH_ACCESS_TOKEN, 'access-delegado-abcdef');
  assert.equal(f.calls.length, 1, 'el token de la autorizacion ya estaba en memoria');
  await assert.rejects(vault.oauthCallback({ state, code: 'otro-codigo-1234' }), /no es valida o ha caducado/);
  assert.ok(vault.auditLog({ action: 'oauth_authorized' }).length === 1);
  assert.ok(!JSON.stringify(vault.auditLog({ limit: 500 })).includes('refresh-delegado'));
  // el estado caduca a los 10 minutos y el proveedor puede denegar
  const s2 = new URL(vault.oauthStart(id, 'user:ana').url).searchParams.get('state');
  c.advance(11 * 60_000);
  await assert.rejects(vault.oauthCallback({ state: s2, code: 'codigo-tardio-1234' }), /no es valida o ha caducado/);
  const s3 = new URL(vault.oauthStart(id, 'user:ana').url).searchParams.get('state');
  await assert.rejects(vault.oauthCallback({ state: s3, error: 'access_denied' }), /no concedio la autorizaci[oó]n/);
  await assert.rejects(vault.oauthCallback({ state: s3, code: 'codigo-1234' }), /no es valida/, 'una denegacion consume el estado');
});

test('OAuth con consentimiento: exige direccion publica, solo vale para ese tipo y avisa si el proveedor no da refresh token', async () => {
  const f = fakeFetch(async () => ({ status: 200, body: { access_token: 'access-sin-refresh-1', expires_in: 3600 } }));
  const noUrl = mem({ fetch: f });
  const id0 = noUrl.vault.create(oauth({ grant: 'authorization_code', auth_url: 'https://login.example.com/authorize' }));
  assert.throws(() => noUrl.vault.oauthStart(id0, 'user:ana'), /TEAMIT_PUBLIC_URL/);
  const { vault } = mem({ fetch: f, publicUrl: 'https://teamit.example.com' });
  const idNo = vault.create({ ...oauth(), name: 'cliente-simple' });
  assert.throws(() => vault.oauthStart(idNo, 'user:ana'), /no usa autorizaci[oó]n con consentimiento/);
  assert.throws(() => vault.create(oauth({ grant: 'authorization_code' })), /necesita el par[aá]metro auth_url/);
  const id = vault.create(oauth({ grant: 'authorization_code', auth_url: 'https://login.example.com/authorize' }));
  const state = new URL(vault.oauthStart(id, 'user:ana').url).searchParams.get('state');
  await assert.rejects(vault.oauthCallback({ state, code: 'codigo-1234' }), /no devolvio un refresh token/);
  assert.equal(vault.get(id).authorization, 'pending');
  for (let i = 0; i < 20; i++) vault.oauthStart(id, 'user:ana');
  assert.throws(() => vault.oauthStart(id, 'user:ana'), (e) => e.status === 429);
});

// ================================================================ Probar credenciales

test('probar SSH: valida la clave sin herramientas externas (PEM, cifrada con frase de paso, OpenSSH) y avisa de lo que falta', async () => {
  const { vault } = mem();
  const mk = (name, fields, params = { host: 'srv.example.com', username: 'deploy', known_hosts: KNOWN }) => vault.create({ name, type: 'ssh', ...base, fields, params });
  const ok = await vault.test(mk('ssh-ok', { private_key: PEM }), 'user:ana');
  assert.equal(ok.ok, true);
  assert.equal(ok.type, 'ed25519');
  assert.match(ok.fingerprint, /^SHA256:[A-Za-z0-9+/]+$/);
  const enc = await vault.test(mk('ssh-enc', { private_key: ENCPEM, passphrase: 'frase-de-paso-1' }), 'user:ana');
  assert.equal(enc.ok, true);
  assert.equal(enc.passphrase_checked, true);
  const wrong = await vault.test(mk('ssh-wrong', { private_key: ENCPEM, passphrase: 'frase-incorrecta-9' }), 'user:ana');
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /frase de paso es incorrecta/);
  assert.equal((await vault.test(mk('ssh-nopass', { private_key: ENCPEM }), 'user:ana')).ok, false);
  assert.equal((await vault.test(mk('ssh-basura', { private_key: 'esto-no-es-una-clave-privada' }), 'user:ana')).ok, false);
  const k = opensshKey();
  const o = await vault.test(mk('ssh-openssh', { private_key: k.pem }), 'user:ana');
  assert.equal(o.ok, true);
  assert.equal(o.type, 'ssh-ed25519');
  assert.equal(o.fingerprint, k.fingerprint);
  const oe = await vault.test(mk('ssh-openssh-enc', { private_key: opensshKey('aes256-ctr').pem, passphrase: 'frase-de-paso-1' }), 'user:ana');
  assert.equal(oe.ok, true);
  assert.equal(oe.passphrase_checked, false, 'honesto: la frase de paso de una clave OpenSSH cifrada no se puede comprobar aqui');
  assert.match(oe.note, /no se puede comprobar/);
  assert.equal((await vault.test(mk('ssh-sin-hosts', { private_key: PEM }, { host: 'srv.example.com', username: 'deploy' }), 'user:ana')).warning.includes('known_hosts'), true);
  const pw = await vault.test(mk('ssh-pw', { password: 'contrasena-ssh-123' }), 'user:ana');
  assert.equal(pw.ok, null);
  const all = JSON.stringify([ok, enc, wrong, o, oe, pw, vault.auditLog({ limit: 500 })]);
  for (const v of ['frase-de-paso-1', 'contrasena-ssh-123', PEM.split('\n')[1]]) assert.ok(!all.includes(v), 'las pruebas no devuelven secretos');
});

test('probar HTTP/web: peticion con la cabecera de la credencial; 2xx bien, 401 mal; solo por https; sin direccion no hay prueba', async () => {
  const f = fakeFetch(async (call) => ({ status: call.url.includes('/privado') ? (call.init.headers.Authorization === `Basic ${Buffer.from('soporte:clave-del-panel-1234').toString('base64')}` ? 200 : 401) : 200 }));
  const { vault } = mem({ fetch: f });
  const good = vault.create({ name: 'basic-ok', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'soporte', url: 'https://panel.example.com/privado' } });
  assert.deepEqual(await vault.test(good, 'user:ana'), { ok: true, status: 200 });
  assert.equal(f.calls[0].init.redirect, 'manual');
  const wrong = vault.create({ name: 'basic-mal', type: 'http_basic', ...base, fields: { password: 'otra-clave-equivocada-1' }, params: { username: 'soporte', url: 'https://panel.example.com/privado' } });
  assert.deepEqual(await vault.test(wrong, 'user:ana'), { ok: false, status: 401 });
  const api = vault.create({ name: 'key-ok', type: 'api_key', ...base, fields: { key: 'xkey-0123456789abc' }, params: { header: 'X-Api-Key', url: 'https://api.example.com/privado' } });
  await vault.test(api, 'user:ana');
  assert.equal(f.calls.at(-1).init.headers['X-Api-Key'], 'xkey-0123456789abc');
  const plain = vault.create({ name: 'basic-http', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'soporte', url: 'http://panel.interno.example.com/privado' } });
  const before = f.calls.length;
  const t = await vault.test(plain, 'user:ana');
  assert.equal(t.ok, false);
  assert.match(t.error, /debe ser https/);
  assert.equal(f.calls.length, before, 'no se envia la credencial por http');
  const nourl = vault.create({ name: 'basic-sin-url', type: 'http_basic', ...base, fields: { password: 'clave-del-panel-1234' }, params: { username: 'soporte' } });
  assert.equal((await vault.test(nourl, 'user:ana')).ok, null);
  const web = vault.create({ name: 'login-web', type: 'web_login', ...base, fields: { password: 'clave-intranet-123' }, params: { login_url: 'https://intranet.example.com/login', username: 'tecnico' } });
  const w = await vault.test(web, 'user:ana');
  assert.equal(w.ok, true);
  assert.match(w.note, /no inicia sesi[oó]n/);
  assert.equal(f.calls.at(-1).init.headers && Object.keys(f.calls.at(-1).init.headers).length, 0, 'al probar el login no se envia ninguna credencial');
  assert.ok(!JSON.stringify(vault.auditLog({ limit: 500 })).includes('clave-del-panel'));
});

test('probar OAuth: pide un token de verdad y solo informa de la caducidad y el ambito', async () => {
  const f = tokenServer();
  const { vault } = mem({ fetch: f });
  const id = vault.create(oauth());
  const r = await vault.test(id, 'user:ana');
  assert.equal(r.ok, true);
  assert.ok(r.expires_in > 3000 && r.expires_in <= 3600);
  assert.equal(r.scope, 'User.Read');
  assert.ok(!JSON.stringify(r).includes('access-token'));
  const bad = mem({ fetch: tokenServer({ fail: 400 }) });
  const r2 = await bad.vault.test(bad.vault.create(oauth()), 'user:ana');
  assert.equal(r2.ok, false);
  assert.match(r2.error, /invalid_client/);
  assert.ok(!r2.error.includes(SECRET));
  const plain = mem().vault;
  assert.equal((await plain.test(plain.create({ name: 'tok', type: 'token', scope: 'global', fields: { token: 'valor-largo-123' } }), 'u')).ok, null);
});

// ================================================================ cambios posteriores y migracion

test('al cambiar parametros o nombre, las variables de los tipos con estructura se regeneran; el tipo no se puede cambiar', () => {
  const { vault } = mem();
  const id = vault.create({ name: 'ssh-cambia', type: 'ssh', ...base, fields: { private_key: PEM }, params: { host: 'srv.example.com', username: 'deploy' } });
  assert.ok(!vault.get(id).env.some((e) => e.env.endsWith('KNOWN_HOSTS')));
  const up = vault.update(id, { params: { known_hosts: KNOWN, port: '2200' } });
  assert.ok(up.env.some((e) => e.env === 'SSH_CAMBIA_KNOWN_HOSTS' && e.as === 'file'));
  assert.ok(up.env.some((e) => e.env === 'SSH_CAMBIA_PORT'));
  assert.equal(up.params.host, 'srv.example.com', 'los parametros no indicados se conservan');
  assert.equal(vault.update(id, { name: 'ssh-renombrada' }).env[0].env, 'SSH_RENOMBRADA_PRIVATE_KEY');
  assert.equal(vault.update(id, { params: { port: '' } }).params.port, undefined, 'un parametro vacio se quita');
  assert.throws(() => vault.update(id, { type: 'token' }), /no se puede cambiar/);
  assert.throws(() => vault.update(id, { params: { host: 'a b' } }), /host no v[aá]lido/);
  const o = vault.create(oauth({ inject: 'client' }));
  assert.ok(vault.get(o).env.some((e) => e.env === 'GRAPH_CLIENT_SECRET'));
  assert.ok(vault.update(o, { params: { inject: 'token' } }).env.some((e) => e.env === 'GRAPH_ACCESS_TOKEN'));
  // tipos libres: el mapa propio puede usar parametros como origen
  const t = vault.create({ name: 'libre', type: 'generic', ...base, fields: { valor: 'secreto-libre-1234' }, params: { region: 'eu-west-1' }, env_map: [{ env: 'LIBRE_VALOR', field: 'valor' }, { env: 'LIBRE_REGION', param: 'region' }] });
  const r = run(vault);
  assert.equal(r.env.LIBRE_REGION, 'eu-west-1');
  assert.equal(r.env.LIBRE_VALOR, 'secreto-libre-1234');
  assert.ok(vault.get(t).env.find((e) => e.env === 'LIBRE_REGION').kind === 'parametro');
  assert.throws(() => vault.create({ name: 'libre2', type: 'generic', ...base, fields: { valor: 'secreto-libre-1234' }, env_map: [{ env: 'X_Y', param: 'no_existe' }] }), /par[aá]metro no_existe, que no existe/);
});

test('migracion del vault: un vault creado antes de los tipos nuevos conserva sus secretos y gana parametros vacios', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'));
  copyFileSync(join(MIGRATIONS, '001_vault.sql'), join(dir, '001_vault.sql'));
  const db = openDb(':memory:');
  migrate(db, dir);
  db.prepare("INSERT INTO secrets (id, name, type, level, scope, project_id, env_map, version, created_by, created_at, updated_at, last_rotated_at) VALUES ('s1', 'viejo', 'token', 'read', 'project', 'p1', '[{\"env\":\"VIEJO\",\"field\":\"token\"}]', 1, 'u', 1, 1, 1)").run();
  db.prepare("INSERT INTO secret_versions (secret_id, version, kid, wrapped_dek, dek_iv, dek_tag, iv, tag, ct, created_at, created_by) VALUES ('s1', 1, 'k', 'a', 'b', 'c', 'd', 'e', 'f', 1, 'u')").run();
  migrate(db, MIGRATIONS);
  const row = db.prepare('SELECT * FROM secrets WHERE id = ?').get('s1');
  assert.equal(row.name, 'viejo');
  assert.equal(row.params, '{}');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM secret_versions WHERE secret_id = ?').get('s1').n, 1, 'las versiones siguen enlazadas');
  db.prepare("INSERT INTO secrets (id, name, type, level, scope, env_map, created_by, created_at, updated_at, last_rotated_at) VALUES ('s2', 'nuevo', 'web_login', 'read', 'global', '[]', 'u', 1, 1, 1)").run();
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
});
