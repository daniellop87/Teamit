# Lanzador de Teamit: lo ejecuta la tarea programada "Teamit" (no hace falta abrirlo a mano).
# Arranca el servidor, guarda su salida en data\logs\teamit.log y lo reinicia si se cae.

$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'comun.ps1')

$raiz = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$cfg = Get-ConfiguracionTeamit -Carpeta $raiz

# Una sesión sin iniciar no trae la ruta del usuario (donde suele estar `claude`): se recarga.
Update-RutaDesdeRegistro

$env:PORT = [string]$cfg.puerto
$env:HOST = '127.0.0.1'
$env:TEAMIT_RUNTIME = [string]$cfg.runtime
$env:TEAMIT_WORKDIR = [string]$cfg.carpeta_agentes

$carpetaLogs = Join-Path $raiz 'data\logs'
New-Item -ItemType Directory -Force -Path $carpetaLogs | Out-Null
$log = Join-Path $carpetaLogs 'teamit.log'
$indice = Join-Path $raiz 'src\index.js'

function Write-Registro {
    param([string]$Texto)
    $linea = '[{0}] {1}' -f (Get-Date -Format 's'), $Texto
    Add-Content -Path $log -Value $linea -Encoding UTF8
}

while ($true) {
    # Rotación sencilla: al pasar de 5 MB se guarda el registro anterior y se empieza otro.
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 5MB)) {
        Move-Item -Path $log -Destination ($log + '.1') -Force
    }
    Write-Registro ("Arrancando Teamit (puerto {0}, agentes: {1})" -f $cfg.puerto, $cfg.runtime)

    # La salida pasa por cmd para conservar los bytes tal cual (con tildes) en el registro.
    $argumentos = '/d /s /c ""' + $cfg.node + '" --no-warnings "' + $indice + '" >> "' + $log + '" 2>&1"'
    $proceso = Start-Process -FilePath 'cmd.exe' -ArgumentList $argumentos -WorkingDirectory $raiz -WindowStyle Hidden -Wait -PassThru

    Write-Registro ("Teamit se ha detenido (código {0}). Se reintenta en 10 segundos." -f $proceso.ExitCode)
    Start-Sleep -Seconds 10
}
