<#
.SYNOPSIS
    Actualiza Teamit a la última versión y lo reinicia. Conserva los datos.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install\windows\actualizar-teamit.ps1
#>
[CmdletBinding()]
param(
    [string]$Carpeta,
    [string]$Rama = 'main'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'comun.ps1')

if (-not (Test-Administrador)) {
    throw 'Ejecuta PowerShell como administrador y vuelve a lanzar este script.'
}
if (-not $Carpeta) { $Carpeta = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$Carpeta = [IO.Path]::GetFullPath($Carpeta)
$cfg = Get-ConfiguracionTeamit -Carpeta $Carpeta

Update-RutaDesdeRegistro
Stop-Teamit -Carpeta $Carpeta

$cambios = & git -C $Carpeta status --porcelain
if ($cambios) {
    Write-Warning 'Hay cambios locales sin guardar: no actualizo el código. Teamit se reinicia con lo que hay.'
}
else {
    Invoke-Comprobado -Exe 'git' -Argumentos @('fetch', 'origin', $Rama) -Carpeta $Carpeta
    Invoke-Comprobado -Exe 'git' -Argumentos @('checkout', $Rama) -Carpeta $Carpeta
    Invoke-Comprobado -Exe 'git' -Argumentos @('pull', '--ff-only', 'origin', $Rama) -Carpeta $Carpeta
}

Start-ScheduledTask -TaskName $script:NombreTarea
if (Wait-Teamit -Puerto $cfg.puerto -Segundos 90) {
    Write-Host ("Teamit actualizado y funcionando en http://127.0.0.1:{0}/" -f $cfg.puerto) -ForegroundColor Green
}
else {
    Write-Warning 'Teamit no ha contestado. Esto es lo que dice Windows y el registro:'
    Show-DiagnosticoTeamit -Carpeta $Carpeta
    exit 1
}
