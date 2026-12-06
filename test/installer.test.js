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
