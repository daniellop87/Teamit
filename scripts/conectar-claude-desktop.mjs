#!/usr/bin/env node
// Conecta un MCP de Teamit con Claude Desktop desde la aplicación instalada, igual que el botón «Conectar con Claude
// Desktop» (Administración › Cerebro › Conectar con Claude), sin que nadie vea el código:
//
//   "%LOCALAPPDATA%\Programs\Teamit\node\node.exe" "%LOCALAPPDATA%\Programs\Teamit\app\scripts\conectar-claude-desktop.mjs" --grupo habilidades
//
// Opciones:
//   --grupo habilidades   el grupo de herramientas (de momento solo «habilidades»)
//   --home <carpeta>      los datos de Teamit (por defecto TEAMIT_HOME o %LOCALAPPDATA%\Teamit)
//   --config <fichero>    la configuración de Claude Desktop (por defecto %APPDATA%\Claude\claude_desktop_config.json)
//   --port <n>            el puerto de Teamit (por defecto el de data\ajustes.json, o 3000)
//   --usuario <nombre>    el administrador a cuyo nombre va el código (por defecto el primero que se creó)
//
// Qué hace: crea el código del grupo (el anterior deja de valer), lo guarda en <home>\data\mcp\<grupo>.token, hace una
// copia de seguridad con fecha de la configuración de Claude Desktop y añade (o actualiza) solo la entrada
// «teamit-<grupo>» dentro de «mcpServers». Si ya estaba igual, no toca la configuración. Después hay que reiniciar Claude
// Desktop. Nunca escribe el código en la pantalla.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../src/db.js';
import { connectClaudeDesktop, desktopConfigFile, MCP_PATHS } from '../src/claude_desktop.js';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const fail = (msg) => { console.error(`No se ha podido conectar: ${msg}`); process.exit(1); };

const grupo = arg('grupo', 'habilidades');
if (!MCP_PATHS[grupo]) fail(`grupo desconocido «${grupo}» (de momento: ${Object.keys(MCP_PATHS).join(', ')})`);
const home = resolve(arg('home', process.env.TEAMIT_HOME || join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'Teamit')));
const dbFile = join(home, 'data', 'teamit.db');
if (!existsSync(dbFile)) fail(`no encuentro la base de datos de Teamit en ${dbFile}. ¿Está instalado y se ha abierto al menos una vez?`);

let port = Number(arg('port', 0));
if (!port) {
  try { port = Number(JSON.parse(readFileSync(join(home, 'data', 'ajustes.json'), 'utf8').replace(/^﻿/, '')).port) || 0; } catch { port = 0; }
}
if (!port) port = Number(process.env.PORT) || 3000;
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('el puerto no es válido');

// El node de Teamit (junto a la carpeta app), para que Claude Desktop no necesite otro Node instalado.
const bundled = join(appDir, '..', 'node', process.platform === 'win32' ? 'node.exe' : 'node');
const nodePath = existsSync(bundled) ? resolve(bundled) : process.execPath;
const configFile = resolve(arg('config', desktopConfigFile()));

const db = openDb(dbFile);
try {
  migrate(db);
  const wanted = arg('usuario', '');
  const admin = wanted
    ? db.prepare("SELECT username FROM users WHERE username = ? AND role = 'admin' AND disabled = 0").get(wanted)
    : db.prepare("SELECT username FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY created_at LIMIT 1").get();
  if (!admin) fail(wanted ? `«${wanted}» no es un administrador activo de Teamit` : 'Teamit no tiene ningún administrador activo todavía: crea la cuenta al abrirlo por primera vez');
  const r = connectClaudeDesktop(db, {
    grupo, who: { user: admin.username, author: admin.username, via: 'cli' }, url: `http://127.0.0.1:${port}${MCP_PATHS[grupo]}`,
    dataDir: join(home, 'data'), configFile, nodePath, bridgePath: join(appDir, 'mcp', 'teamit-bridge.mjs'),
  });
  console.log(`Hecho: «Teamit · ${grupo[0].toUpperCase()}${grupo.slice(1)}» conectado con Claude Desktop (a nombre de ${admin.username}).`);
  console.log(`  Configuración: ${r.config_file}${r.created ? ' (creada)' : r.changed ? '' : ' (ya estaba así: no se ha tocado)'}`);
  if (r.backup) console.log(`  Copia de seguridad: ${r.backup}`);
  console.log(`  Servidor: «${r.server}» → ${r.url}`);
  console.log(`  El código está en ${r.token_file} (no se enseña; el anterior ha dejado de valer).`);
  console.log(`  Otros servidores de Claude Desktop, intactos: ${r.servers.filter((s) => s !== r.server).join(', ') || 'ninguno'}.`);
  console.log('Reinicia Claude Desktop (ciérralo del todo desde la bandeja del sistema y ábrelo) para que lo vea. Teamit tiene que estar abierto.');
} catch (err) {
  fail(err.message);
} finally {
  try { db.close(); } catch { /* ya cerrada */ }
}
