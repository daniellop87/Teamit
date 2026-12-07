# Pasa de la instalacion antigua de Teamit (scripts de PowerShell + tarea programada) a la aplicacion.
# Lo ejecuta el instalador, con permisos de administrador porque la tarea programada se creo asi. No hace falta lanzarlo a mano.
#
#   1. Averigua donde estaba la instalacion antigua (lo dice la propia tarea programada).
#   2. La para.
#   3. Copia sus datos a la carpeta de datos de la aplicacion, solo si la aplicacion aun no tiene los suyos.
#   4. Quita la tarea programada y el acceso directo antiguo. La carpeta antigua no se borra.
#
# (Sin tildes a proposito: Windows PowerShell 5.1 las estropea en ficheros sin marca UTF-8.)
param(
    [Parameter(Mandatory = $true)][string]$Destino,
    [string]$Carpeta = '',
    [string]$Tarea = 'Teamit'
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Destino | Out-Null
$registro = Join-Path $Destino 'migracion.log'
function Write-Nota {
    param([string]$Texto)
    Add-Content -Path $registro -Value ('[{0}] {1}' -f (Get-Date -Format 's'), $Texto) -Encoding UTF8
}

try {
    $programada = Get-ScheduledTask -TaskName $Tarea -ErrorAction SilentlyContinue
    if ((-not $Carpeta) -and $programada) {
        foreach ($accion in $programada.Actions) {
            $m = [regex]::Match([string]$accion.Arguments, '-File\s+"([^"]+)\\install\\windows\\iniciar-teamit\.ps1"')
            if ($m.Success) { $Carpeta = $m.Groups[1].Value }
            elseif ($accion.WorkingDirectory -and (Test-Path (Join-Path $accion.WorkingDirectory 'src\index.js'))) { $Carpeta = [string]$accion.WorkingDirectory }
        }
    }
    Write-Nota ("Instalacion anterior: {0}" -f $(if ($Carpeta) { $Carpeta } else { '(no encontrada)' }))

    # 1. Parar la instalacion antigua: la tarea y los procesos que arranco (el lanzador y el servidor).
    if ($programada) { Stop-ScheduledTask -TaskName $Tarea -ErrorAction SilentlyContinue }
    if ($Carpeta) {
        $marcas = @((Join-Path $Carpeta 'install\windows\iniciar-teamit.ps1'), (Join-Path $Carpeta 'src\index.js'))
        Get-CimInstance Win32_Process | Where-Object {
            $linea = $_.CommandLine
            $linea -and ($marcas | Where-Object { $linea.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
        } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 2
    }

    # 2. Datos: base de datos, vault (con su clave) y copias de seguridad. Nunca se pisa lo que ya tenga la aplicacion.
    $origen = ''
    if ($Carpeta) { $origen = Join-Path $Carpeta 'data' }
    $nuevo = Join-Path $Destino 'data'
    if ($origen -and (Test-Path (Join-Path $origen 'teamit.db')) -and (-not (Test-Path (Join-Path $nuevo 'teamit.db')))) {
        & robocopy $origen $nuevo /E /XD logs trabajo /XF servicio.json /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "No se pudieron copiar los datos (robocopy $LASTEXITCODE)" }
        Write-Nota 'Datos copiados.'
        if (Test-Path (Join-Path $origen 'trabajo')) {
            & robocopy (Join-Path $origen 'trabajo') (Join-Path $Destino 'trabajo') /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
        }
        # Lo que se eligio al instalar (agentes reales o de demostracion, puerto) pasa a los ajustes de la aplicacion.
        $servicio = Join-Path $origen 'servicio.json'
        $ajustes = Join-Path $nuevo 'ajustes.json'
        if ((Test-Path $servicio) -and (-not (Test-Path $ajustes))) {
            $cfg = Get-Content $servicio -Raw | ConvertFrom-Json
            $nuevos = [ordered]@{}
            if (@('mock', 'claude') -contains [string]$cfg.runtime) { $nuevos.runtime = [string]$cfg.runtime }
            if ($cfg.puerto -and ([int]$cfg.puerto -ne 3000)) { $nuevos.port = [int]$cfg.puerto }
            if ($nuevos.Count) { ($nuevos | ConvertTo-Json) | Set-Content -Path $ajustes -Encoding ASCII }
        }
    }
    else {
        Write-Nota 'No se copian datos (no los hay, o la aplicacion ya tiene los suyos).'
    }

    # 3. Quitar el arranque antiguo.
    if ($programada) {
        Unregister-ScheduledTask -TaskName $Tarea -Confirm:$false
        Write-Nota 'Tarea programada eliminada.'
    }
    $atajo = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'Teamit.url'
    if (Test-Path $atajo) { Remove-Item $atajo -Force -ErrorAction SilentlyContinue }
    Write-Nota 'Hecho.'
    exit 0
}
catch {
    Write-Nota ('ERROR: ' + $_.Exception.Message)
    exit 1
}
