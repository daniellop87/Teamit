import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// No hay PowerShell en CI de Linux: aqui se comprueba lo que si se puede sin ejecutarlo.
const dir = join(import.meta.dirname, '..', 'install', 'windows');
const files = readdirSync(dir).filter((f) => f.endsWith('.ps1'));
const read = (f) => readFileSync(join(dir, f));
const text = (f) => read(f).toString('utf8').replace(/^﻿/, '');

test('los scripts de Windows llevan marca UTF-8 (sin ella, Windows PowerShell 5.1 estropea las tildes)', () => {
  assert.ok(files.length >= 5);
  for (const f of files) {
    const b = read(f);
    assert.deepEqual([...b.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${f} sin BOM`);
  }
});

test('llaves, parentesis y corchetes estan equilibrados (fuera de comentarios y textos)', () => {
  for (const f of files) {
    const code = text(f)
      .replace(/<#[\s\S]*?#>/g, '')
      .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/"(?:[^"`]|`.)*"/g, '""');
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']]) {
      const o = code.split(open).length - 1, c = code.split(close).length - 1;
      assert.equal(o, c, `${f}: ${open}${close} desequilibrados (${o} frente a ${c})`);
    }
  }
});

test('los ficheros que se cargan existen y cada script usa solo funciones que alguien define', () => {
  const defined = new Set([...text('comun.ps1').matchAll(/^function ([\w-]+)/gm)].map((m) => m[1]));
  for (const f of files) {
    for (const m of text(f).matchAll(/\. \(Join-Path \$PSScriptRoot '([\w.-]+)'\)/g)) {
      assert.ok(existsSync(join(dir, m[1])), `${f} carga ${m[1]}, que no existe`);
    }
    if (f === 'comun.ps1') continue;
    const used = [...text(f).matchAll(/\b(Test-Administrador|Update-RutaDesdeRegistro|Test-NodeValido|Install-ConWinget|Invoke-Comprobado|Stop-Teamit|Wait-Teamit|Get-ConfiguracionTeamit|Show-DiagnosticoTeamit)\b/g)].map((m) => m[1]);
    for (const u of used) assert.ok(defined.has(u), `${f} usa ${u}, que comun.ps1 no define`);
    assert.match(text(f), /comun\.ps1/, `${f} no carga comun.ps1`);
  }
});

test('lo que escribe el instalador es lo que lee el lanzador, y apunta a ordenes que existen', () => {
  const installer = text('instalar-teamit.ps1');
  const launcher = text('iniciar-teamit.ps1');
  const written = [...installer.match(/\$ajustes = \[ordered\]@\{([\s\S]*?)\}/)[1].matchAll(/^\s*(\w+)\s*=/gm)].map((m) => m[1]);
  assert.deepEqual(written.sort(), ['carpeta_agentes', 'node', 'puerto', 'runtime']);
  for (const k of written) assert.match(launcher, new RegExp(`\\$cfg\\.${k}\\b`), `el lanzador no lee ${k}`);
  assert.match(installer, /data\\servicio\.json/);
  assert.match(launcher, /Get-ConfiguracionTeamit/);
  // el administrador se crea con la orden real de la CLI y la contrasena viaja solo por el entorno del proceso
  assert.match(installer, /'src\\cli\.js', 'create-user'/);
  assert.match(readFileSync(join(dir, '..', '..', 'src', 'cli.js'), 'utf8'), /cmd === 'create-user'/);
  assert.match(installer, /TEAMIT_NEW_PASSWORD/);
  assert.doesNotMatch(installer, /Set-Content[^\n]*(clave|password)/i, 'la contrasena no se escribe en ningun fichero');
  assert.match(installer, /Remove-Item Env:\\TEAMIT_NEW_PASSWORD/);
});

test('la tarea arranca con el equipo, sin pedir contrasena y sin abrir la red', () => {
  const t = text('instalar-teamit.ps1');
  assert.match(t, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(t, /-LogonType \$Tipo/);
  assert.match(t, /-RunLevel Limited/, 'sin privilegios de administrador');
  assert.match(t, /-RestartCount/);
  assert.doesNotMatch(t, /New-NetFirewallRule/, 'no abre puertos');
  assert.doesNotMatch(t, /-Password|-User 'SYSTEM'|NT AUTHORITY/i, 'ni guarda contrasenas ni usa la cuenta SYSTEM');
  assert.match(text('iniciar-teamit.ps1'), /\$env:HOST = '127\.0\.0\.1'/, 'solo escucha en este equipo');
});

test('si Windows no deja arrancar sin sesion (cuentas AzureAD), el instalador cambia solo a arrancar al iniciar sesion', () => {
  const t = text('instalar-teamit.ps1');
  // se parte de S4U salvo en cuentas AzureAD, y si S4U no contesta se vuelve a registrar como Interactive
  assert.match(t, /\$tipoTarea = 'S4U'/);
  assert.match(t, /\$env:USERDOMAIN -eq 'AzureAD'/);
  assert.match(t, /if \(\(-not \$funciona\) -and \(\$tipoTarea -eq 'S4U'\)\)/);
  assert.match(t, /Register-TareaTeamit -Tipo \$tipoTarea/);
  assert.match(t, /\$tipoTarea = 'Interactive'/);
  // y si nada funciona, enseña el motivo en vez de un mensaje generico
  assert.match(t, /Show-DiagnosticoTeamit -Carpeta \$Carpeta/);
  assert.match(text('actualizar-teamit.ps1'), /Show-DiagnosticoTeamit/);
});

// ================================================================ la aplicacion de Windows (instalador + icono junto al reloj)
// Se construye y se prueba de verdad en GitHub Actions (windows-app.yml). Aqui se vigila lo que se puede sin Windows:
// que las piezas, escritas en lenguajes distintos, sigan diciendo lo mismo.

const appDir = join(dir, 'app');
const appText = (f) => readFileSync(join(appDir, f)).toString('utf8').replace(/^﻿/, '');
const repo = (...p) => readFileSync(join(dir, '..', '..', ...p), 'utf8');

test('aplicacion: los scripts y el instalador llevan marca UTF-8 y tienen las llaves equilibradas', () => {
  const scripts = readdirSync(appDir).filter((f) => f.endsWith('.ps1'));
  assert.deepEqual(scripts.sort(), ['construir.ps1', 'migrar-a-la-app.ps1', 'probar-instalador.ps1']);
  for (const f of [...scripts, 'teamit.iss']) {
    assert.deepEqual([...readFileSync(join(appDir, f)).subarray(0, 3)], [0xef, 0xbb, 0xbf], `${f} sin BOM`);
  }
  for (const f of scripts) {
    const code = appText(f)
      .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/"(?:[^"`]|`.)*"/g, '""');
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']]) {
      assert.equal(code.split(open).length, code.split(close).length, `${f}: ${open}${close} desequilibrados`);
    }
  }
});

test('PowerShell no distingue mayusculas: ninguna variable se escribe de dos maneras ($tarea y $Tarea son la misma, y una pisa a la otra)', () => {
  // Fallo real: en la migracion, `$tarea = Get-ScheduledTask -TaskName $Tarea` convertia el nombre de la tarea en otra cosa.
  const all = [...files.map((f) => [f, text(f)]), ...readdirSync(appDir).filter((f) => f.endsWith('.ps1')).map((f) => [`app/${f}`, appText(f)])];
  assert.ok(all.length >= 8);
  for (const [f, src] of all) {
    const seen = new Map();
    const names = [...src.matchAll(/[$@](?:script:|global:)?([A-Za-z_]\w*)/g), ...src.matchAll(/-(?:SessionVariable|OutVariable|ErrorVariable)\s+(\w+)/g)];
    for (const [, name] of names) {
      const key = name.toLowerCase();
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(name);
    }
    const twice = [...seen.values()].filter((s) => s.size > 1).map((s) => [...s].join(' / '));
    assert.deepEqual(twice, [], `${f}: la misma variable escrita de dos maneras`);
  }
});

test('aplicacion: el lanzador se compila con el C# que trae Windows (version 5), sin sintaxis posterior', () => {
  // fuera comentarios y textos (primero los literales @"...", que no usan la barra invertida como escape)
  const cs = appText('Teamit.cs').replace(/^\s*\/\/.*$/gm, '').replace(/@"(?:[^"]|"")*"/g, '""').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  assert.doesNotMatch(cs, /\$""/, 'cadenas interpoladas');
  assert.doesNotMatch(cs, /\?\.|\?\[/, 'operador ?.');
  assert.doesNotMatch(cs, /\bnameof\s*\(/, 'nameof');
  assert.doesNotMatch(cs, /\)\s*=>\s*[^{\s]/, 'miembros con cuerpo de expresion o lambdas (se usan delegados)');
  assert.doesNotMatch(cs, /\bout\s+(var|int|string)\s+\w+\s*\)/, 'variables out declaradas en la llamada');
  assert.match(appText('construir.ps1'), /Framework64\\v4\.0\.30319\\csc\.exe/);
  // El servidor sirve el diseño nuevo en el navegador (también la primera cuenta): el instalador debe llevar desktop\ui.
  assert.match(appText('construir.ps1'), /Copy-Item \(Join-Path \$raiz 'desktop\\ui'\)/);
});

test('aplicacion: lanzador, servidor, instalador y prueba hablan el mismo idioma (codigos de salida, ordenes, rutas y claves)', async () => {
  const cs = appText('Teamit.cs'), iss = appText('teamit.iss'), build = appText('construir.ps1'), probe = appText('probar-instalador.ps1');
  const mode = await import('../src/appmode.js');
  // codigos de salida y ordenes por la entrada estandar
  assert.equal(Number(cs.match(/RestartCode = (\d+)/)[1]), mode.RESTART_CODE);
  assert.equal(Number(cs.match(/PortBusyCode = (\d+)/)[1]), mode.PORT_BUSY_CODE);
  const index = repo('src', 'index.js');
  for (const word of ['salir', 'reiniciar']) {
    assert.match(cs, new RegExp(`WriteLine\\("${word}"\\)`));
    assert.match(repo('src', 'appmode.js') + index, new RegExp(`'${word}'`), `el servidor no entiende "${word}"`);
  }
  // lo que el lanzador le pasa al servidor es lo que el servidor lee
  // (con Environment.SetEnvironmentVariable: el servidor hereda el entorno del lanzador; psi.EnvironmentVariables falla si el
  // entorno trae la misma variable con dos mayúsculas distintas)
  for (const name of ['TEAMIT_SUPERVISED', 'TEAMIT_SETUP_TOKEN', 'TEAMIT_LOCAL_TOKEN']) {
    assert.match(cs, new RegExp(`SetEnvironmentVariable\\("${name}"`));
    assert.match(index, new RegExp(name));
  }
  assert.doesNotMatch(cs, /psi\.EnvironmentVariables/);
  assert.match(cs, /SetEnvironmentVariable\("HOST", "127\.0\.0\.1"\)/, 'solo escucha en este equipo');
  assert.doesNotMatch(cs, /SetEnvironmentVariable\("PORT"/, 'el puerto lo decide el servidor (variable, ajustes o 3000) para poder cambiarlo desde la pantalla');
  // la ruta de programas al día, Git Bash para Claude Code y, al salir, el árbol de procesos entero
  assert.match(cs, /EnvironmentVariableTarget\.Machine/);
  assert.match(cs, /CLAUDE_CODE_GIT_BASH_PATH/);
  assert.match(cs, /taskkill", "\/T \/F \/PID/);
  assert.match(cs, /X-Teamit-Local/);
  assert.match(repo('src', 'api_system.js'), /x-teamit-local/);
  assert.match(cs, /"#instalar=" \+ setupToken/);
  assert.match(repo('desktop', 'ui', 'web.js'), /#instalar=/, 'la pantalla del navegador (la aplicación nueva) crea la primera cuenta');
  // abrir Teamit lleva a la ventana de Teamit de escritorio, nunca a la version web: el lanzador se lo pide con --abrir y
  // reconoce cualquier copia en marcha por su mutex (tambien una abierta a mano)
  const desk = repo('desktop', 'src', 'main.rs');
  assert.match(cs, /DesktopMutexName = "TeamitEscritorioMutex"/);
  assert.match(desk, /named\("TeamitEscritorioMutex"\)/);
  assert.match(cs, /"--abrir=" \+/);
  assert.match(desk, /strip_prefix\("--abrir="\)/);
  assert.match(desk, /win::request_open\(/, 'una segunda copia con --abrir se lo pasa a la que esta en marcha');
  assert.doesNotMatch(cs, /FocusExistingWindow|"VentanaPropia", !/, 'sin opciones de la ventana web en el menu');
  assert.equal(cs.match(/LaunchBrowser\(/g).length, 2, 'el navegador solo se abre para crear la cuenta la primera vez');
  assert.doesNotMatch(desk, /open_web/, 'Teamit de escritorio no abre la version web');
  // lo que se instala esta donde el lanzador lo busca
  assert.match(cs, /Path\.Combine\(exeDir, "node", "node\.exe"\)/);
  assert.match(cs, /Path\.Combine\(exeDir, "app", "src", "index\.js"\)/);
  assert.match(build, /'node\\node\.exe'/);
  for (const d of ['src', 'public', 'migrations', 'bin']) assert.match(build, new RegExp(`'${d}'`), `el instalador no incluye ${d}`);
  assert.match(build, /migrar-a-la-app\.ps1/);
  assert.match(iss, /\{app\}\\migrar-a-la-app\.ps1/);
  // sin permisos de administrador, y arranque con Windows en la misma clave que maneja el icono
  assert.match(iss, /^PrivilegesRequired=lowest$/m);
  assert.match(iss, /ValueName: "Teamit"; ValueData: """\{app\}\\Teamit\.exe"" --background"/);
  assert.match(cs, /k\.SetValue\("Teamit", Quote\(exePath\) \+ " --background"\)/);
  assert.match(iss, /Teamit\.exe'\), '--quit'/, 'antes de copiar ficheros se cierra la copia en marcha');
  assert.match(cs, /HasArg\(args, "--quit"\)/);
  // las actualizaciones: el lanzador busca el fichero que publica el flujo de GitHub y relanza con la opcion que el instalador entiende
  const flow = repo('.github', 'workflows', 'windows-app.yml');
  assert.match(cs, /"TeamitSetup\.exe"\.Equals/);
  assert.match(flow, /dist\/TeamitSetup\.exe/);
  assert.match(iss, /^OutputBaseFilename=TeamitSetup$/m);
  assert.match(cs, /\/SILENT \/NORESTART \/RELANZAR=1/);
  assert.match(iss, /\{param:RELANZAR\|0\}/);
  assert.match(flow, /construir\.ps1 -InstalarInnoSetup/);
  assert.match(flow, /probar-instalador\.ps1/);
  // la prueba mira la misma ficha de desinstalacion que crea el instalador
  const appId = iss.match(/^AppId=\{(\{[0-9A-F-]+\})$/m)[1];
  assert.ok(probe.includes(`${appId}_is1`));
  // la version del paquete es la que se publica
  assert.match(JSON.parse(repo('package.json')).version, /^\d+\.\d+\.\d+$/);
});

test('aplicacion: la migracion desde la instalacion antigua entiende lo que aquella dejo', () => {
  const m = appText('migrar-a-la-app.ps1');
  const old = text('instalar-teamit.ps1');
  // la tarea antigua se llama igual y arranca el lanzador que la migracion busca
  assert.match(old, /iniciar-teamit\.ps1/);
  assert.match(m, /iniciar-teamit\\\.ps1/);
  assert.match(m, /\[string\]\$Tarea = 'Teamit'/);
  assert.match(appText('teamit.iss'), /OldTaskName = 'Teamit'/);
  // lee las mismas claves que escribio el instalador antiguo y las pasa a los ajustes de la aplicacion
  for (const k of ['puerto', 'runtime']) assert.match(m, new RegExp(`\\$cfg\\.${k}\\b`));
  assert.match(m, /ajustes\.json/);
  assert.match(m, /\/XF servicio\.json/);
  assert.match(m, /-not \(Test-Path \(Join-Path \$nuevo 'teamit\.db'\)\)/, 'nunca pisa los datos que ya tenga la aplicacion');
  assert.doesNotMatch(m, /Remove-Item[^\n]*\$Carpeta/, 'la carpeta antigua no se borra');
});
