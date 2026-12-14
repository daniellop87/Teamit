import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { desktopDir, isSensitiveName, publicCandidate, scanDesktop } from '../src/mcp/desktop.js';

let root, dir;
const write = (rel, content) => {
  const file = join(dir, ...rel.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};

before(() => {
  root = mkdtempSync(join(tmpdir(), 'teamit-desktop-'));
  dir = join(root, 'Claude');
  write('claude_desktop_config.json', {
    mcpServers: {
      filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/datos'] },
      github: { command: 'node', args: ['gh.js'], env: { GITHUB_TOKEN: 'ghp_supersecreto', GITHUB_API: 'https://api.github.com', MI_PASSWORD: '' } },
      remoto: { url: 'https://mcp.ejemplo.com/sse' },
    },
  });
  write('Claude Extensions/ant.cmdb/manifest.json', {
    dxt_version: '0.1', name: 'cmdb', display_name: 'CMDB', version: '1.2.0', description: 'Inventario de equipos',
    server: {
      type: 'node', entry_point: 'server/index.js',
      mcp_config: {
        command: 'node', args: ['${__dirname}/server/index.js', '--url', '${user_config.base_url}'],
        env: { CMDB_TOKEN: '${user_config.api_token}', CMDB_REGION: '${user_config.region}' },
        platforms: { win32: { command: 'node.exe', args: ['${__dirname}${/}server${/}index.js'] } },
      },
    },
    user_config: {
      base_url: { type: 'string', title: 'URL', default: 'https://cmdb.default.example' },
      api_token: { type: 'string', title: 'Token de la API', sensitive: true, required: true },
      region: { type: 'string', title: 'Región', required: true },
    },
  });
  write('Claude Extensions Settings/ant.cmdb.json', { isEnabled: true, userConfig: { base_url: 'https://cmdb.empresa.example', api_token: 'tok-12345678' } });
  write('Claude Extensions/ant.simple/manifest.json', { name: 'simple', server: { type: 'node', entry_point: 'main.js' } });
  write('Claude Extensions Settings/ant.simple.json', { isEnabled: false });
  write('Claude Extensions/ant.sinarrancar/manifest.json', { name: 'sin-arrancar', server: {} });
  write('Claude Extensions/ant.roto/manifest.json', '{ esto no es json');
  write('Claude Extensions/ant.argsecreto/manifest.json', { name: 'argsecreto', server: { mcp_config: { command: 'x', args: ['--clave', '${user_config.api_key}'] } }, user_config: { api_key: { sensitive: true } } });
  write('Claude Extensions/ant.raro/manifest.json', { name: 'raro', server: { mcp_config: { command: 'x', args: ['${NO_EXISTE}'] } } });
  write('Claude Extensions/fichero-suelto.txt', 'no es una extensión');
});
after(() => rmSync(root, { recursive: true, force: true }));

const scan = (extra = {}) => scanDesktop({ dir, platform: 'linux', home: '/home/ana', ...extra });
const by = (r, key) => r.candidates.find((c) => c.key === key);

test('encuentra los servidores de claude_desktop_config.json y las extensiones, sin romperse con lo corrupto', () => {
  const r = scan();
  assert.equal(r.found, true);
  assert.deepEqual(r.candidates.map((c) => c.key).sort(), ['cfg:filesystem', 'cfg:github', 'cfg:remoto', 'ext:ant.argsecreto', 'ext:ant.cmdb', 'ext:ant.raro', 'ext:ant.simple', 'ext:ant.sinarrancar']);
  assert.ok(r.warnings.some((w) => /ant\.roto\/manifest\.json/.test(w)), 'avisa del manifest corrupto en vez de fallar');
});

test('configuración clásica: comando y argumentos tal cual; lo sensible no se queda en el entorno público', () => {
  const r = scan();
  const fs = by(r, 'cfg:filesystem');
  assert.deepEqual([fs.command, fs.args, fs.importable], ['npx', ['-y', '@modelcontextprotocol/server-filesystem', '/datos'], true]);
  const gh = by(r, 'cfg:github');
  assert.deepEqual(gh.env, { GITHUB_API: 'https://api.github.com' }, 'solo lo no sensible');
  assert.deepEqual(gh._secrets, { GITHUB_TOKEN: 'ghp_supersecreto' });
  assert.deepEqual(gh.needs, [{ env: 'GITHUB_TOKEN', label: 'GITHUB_TOKEN', found: true }, { env: 'MI_PASSWORD', label: 'MI_PASSWORD', found: false }]);
  // Una remota (solo url) se importa con el puente HTTP de Teamit; sin cabeceras no necesita credenciales.
  const remote = by(r, 'cfg:remoto');
  assert.equal(remote.importable, true);
  assert.deepEqual([remote.command, remote.args], ['node', ['teamit:mcp-http-bridge', '--url', 'https://mcp.ejemplo.com/sse']]);
  assert.deepEqual([remote.env, remote._secrets, remote.needs], [{}, {}, []]);
});

test('extensión .dxt: sustituye ${__dirname} y la configuración, usa el valor por defecto y separa lo sensible', () => {
  const c = by(scan(), 'ext:ant.cmdb');
  assert.equal(c.display_name, 'CMDB');
  assert.equal(c.version, '1.2.0');
  assert.equal(c.command, 'node');
  assert.deepEqual(c.args, [join(dir, 'Claude Extensions', 'ant.cmdb') + '/server/index.js', '--url', 'https://cmdb.empresa.example']);
  assert.deepEqual(c.env, { CMDB_REGION: '' }, 'lo no sensible y sin valor queda vacío');
  assert.deepEqual(c._secrets, { CMDB_TOKEN: 'tok-12345678' });
  assert.deepEqual(c.needs, [{ env: 'CMDB_TOKEN', label: 'Token de la API', found: true }]);
  assert.ok(c.warnings.some((w) => /Falta configurar «Región»/.test(w)));
  assert.equal(c.enabled_in_desktop, true);
});

test('el valor por defecto se usa cuando la persona no cambió el ajuste', () => {
  const c = by(scan(), 'ext:ant.cmdb');
  write('Claude Extensions Settings/ant.cmdb.json', { isEnabled: true, userConfig: { api_token: 'tok-12345678' } });
  const again = by(scan(), 'ext:ant.cmdb');
  assert.equal(again.args[2], 'https://cmdb.default.example');
  write('Claude Extensions Settings/ant.cmdb.json', { isEnabled: true, userConfig: { base_url: 'https://cmdb.empresa.example', api_token: 'tok-12345678' } });
  assert.ok(c);
});

test('un dato sensible que Claude Desktop guarda cifrado no se copia como si fuera la credencial: se pide', () => {
  write('Claude Extensions Settings/ant.cmdb.json', { isEnabled: true, userConfig: { base_url: 'https://cmdb.empresa.example', api_token: '__encrypted__:djEwAAAAAAAAAAAAAAAAAAAAAAAAAA==' } });
  try {
    const c = by(scan(), 'ext:ant.cmdb');
    assert.deepEqual(c.needs, [{ env: 'CMDB_TOKEN', label: 'Token de la API', found: false }]);
    assert.ok(!JSON.stringify(c).includes('__encrypted__'), 'el texto cifrado no llega a ninguna parte');
    assert.ok(c.warnings.some((w) => /guarda «Token de la API» cifrado/.test(w)));
  } finally {
    write('Claude Extensions Settings/ant.cmdb.json', { isEnabled: true, userConfig: { base_url: 'https://cmdb.empresa.example', api_token: 'tok-12345678' } });
  }
});

test('hay anulaciones por plataforma (Windows) y ${/} se sustituye por el separador', () => {
  const c = by(scan({ platform: 'win32' }), 'ext:ant.cmdb');
  assert.equal(c.command, 'node.exe');
  assert.deepEqual(c.args, [join(dir, 'Claude Extensions', 'ant.cmdb') + sep + 'server' + sep + 'index.js']);
});

test('sin mcp_config se arranca por entry_point; una extensión desactivada se marca; sin comando no es importable', () => {
  const r = scan();
  const simple = by(r, 'ext:ant.simple');
  assert.deepEqual([simple.command, simple.args, simple.enabled_in_desktop], ['node', [join(dir, 'Claude Extensions', 'ant.simple', 'main.js')], false]);
  const none = by(r, 'ext:ant.sinarrancar');
  assert.equal(none.importable, false);
  assert.match(none.warnings[0], /no indica cómo arrancar/);
});

test('un dato sensible en un argumento no se importa (no hay forma segura de guardarlo), y las variables raras se avisan', () => {
  const r = scan();
  const a = by(r, 'ext:ant.argsecreto');
  assert.equal(a.importable, false);
  assert.ok(a.warnings.some((w) => /argumento depende de un dato sensible/.test(w)));
  assert.deepEqual(a.args, ['--clave', '']);
  assert.ok(by(r, 'ext:ant.raro').warnings.some((w) => /Variable desconocida.*NO_EXISTE/.test(w)));
});

test('publicCandidate quita los secretos, y ningún dato sensible aparece en lo que viaja al navegador', () => {
  const json = JSON.stringify(scan().candidates.map(publicCandidate));
  for (const secreto of ['ghp_supersecreto', 'tok-12345678', '_secrets']) assert.ok(!json.includes(secreto), `${secreto} no debe salir`);
});

test('carpeta inexistente o ilegible: no falla', () => {
  assert.deepEqual(scanDesktop({ dir: join(root, 'no-existe') }), { dir: join(root, 'no-existe'), found: false, candidates: [], warnings: [] });
  const vacia = join(root, 'vacia'); mkdirSync(vacia);
  assert.equal(scanDesktop({ dir: vacia }).candidates.length, 0);
});

test('ubicación de Claude Desktop según el sistema, y se puede cambiar', () => {
  assert.equal(desktopDir({ env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, platform: 'win32', home: 'C:\\Users\\a' }), join('C:\\Users\\a\\AppData\\Roaming', 'Claude'));
  assert.equal(desktopDir({ env: {}, platform: 'darwin', home: '/Users/a' }), join('/Users/a', 'Library', 'Application Support', 'Claude'));
  assert.equal(desktopDir({ env: {}, platform: 'linux', home: '/home/a' }), join('/home/a', '.config', 'Claude'));
  assert.equal(desktopDir({ env: { TEAMIT_CLAUDE_DESKTOP_DIR: '/otra' }, platform: 'win32' }), '/otra');
});

test('qué nombres se consideran sensibles', () => {
  for (const n of ['GITHUB_TOKEN', 'API_KEY', 'apikey', 'CLIENT_SECRET', 'DB_PASSWORD', 'MY_PWD', 'AUTHORIZATION', 'PRIVATE_KEY', 'SSH_KEY']) assert.ok(isSensitiveName(n), n);
  for (const n of ['GITHUB_API', 'BASE_URL', 'REGION', 'KEYBOARD', 'USERNAME', 'HOST']) assert.ok(!isSensitiveName(n), n);
});
