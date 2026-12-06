<#
.SYNOPSIS
    Quita el arranque automático de Teamit y lo para. Por defecto conserva todos los datos.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install\windows\desinstalar-teamit.ps1

.EXAMPLE
    # Borra también la base de datos, el vault y los registros (no se puede deshacer)
    powershell -ExecutionPolicy Bypass -File .\install\windows\desinstalar-teamit.ps1 -BorrarDatos
#>
[CmdletBinding()]
param(
    [string]$Carpeta,
    [switch]$BorrarDatos
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'comun.ps1')

if (-not (Test-Administrador)) {
    throw 'Ejecuta PowerShell como administrador y vuelve a lanzar este script.'
}
if (-not $Carpeta) { $Carpeta = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$Carpeta = [IO.Path]::GetFullPath($Carpeta)

Stop-Teamit -Carpeta $Carpeta
if (Get-ScheduledTask -TaskName $script:NombreTarea -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $script:NombreTarea -Confirm:$false
    Write-Host "Tarea programada '$($script:NombreTarea)' eliminada."
}
$atajo = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'Teamit.url'
if (Test-Path $atajo) { Remove-Item $atajo -Force }

if ($BorrarDatos) {
    $datos = Join-Path $Carpeta 'data'
    if (Test-Path $datos) {
        Write-Warning "Se va a borrar $datos (usuarios, tickets, credenciales y copias)."
        $respuesta = Read-Host "Escribe BORRAR para confirmar"
        if ($respuesta -ceq 'BORRAR') { Remove-Item $datos -Recurse -Force; Write-Host 'Datos borrados.' }
        else { Write-Host 'No se ha borrado nada.' }
    }
}
else {
    Write-Host ("Teamit ya no arranca solo. Los datos siguen en {0}" -f (Join-Path $Carpeta 'data'))
}
