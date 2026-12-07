# Funciones comunes de los scripts de Teamit para Windows.
# No se ejecuta solo: lo cargan instalar-, actualizar-, desinstalar- e iniciar-teamit.ps1.

$script:NombreTarea = 'Teamit'

function Test-Administrador {
    $identidad = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identidad)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Tras instalar un programa, la sesión actual no ve su ruta hasta que se recarga desde el registro.
function Update-RutaDesdeRegistro {
    $maquina = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $usuario = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($maquina, $usuario) | Where-Object { $_ }) -join ';'
}

# Teamit necesita Node 22.13 o superior.
function Test-NodeValido {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return $false }
    $texto = (& $cmd.Source -v) 2>$null
    if ($texto -match '^v(\d+)\.(\d+)') {
        $mayor = [int]$Matches[1]
        $menor = [int]$Matches[2]
        return ($mayor -gt 22) -or ($mayor -eq 22 -and $menor -ge 13)
    }
    return $false
}

function Install-ConWinget {
    param([string]$Id, [string]$Nombre)
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "Falta $Nombre y no encuentro winget para instalarlo. Instálalo a mano y vuelve a ejecutar este script."
    }
    Write-Host "Instalando $Nombre con winget..."
    & winget install --id $Id -e --silent --accept-package-agreements --accept-source-agreements
    Update-RutaDesdeRegistro
}

# Ejecuta un programa y falla si termina con error (PowerShell no lo hace solo con programas externos).
function Invoke-Comprobado {
    param([string]$Exe, [string[]]$Argumentos, [string]$Carpeta)
    Push-Location $Carpeta
    try {
        & $Exe @Argumentos
        if ($LASTEXITCODE -ne 0) { throw "Ha fallado: $Exe $($Argumentos -join ' ') (código $LASTEXITCODE)" }
    }
    finally { Pop-Location }
}

# Para la tarea y cualquier proceso de ESTA instalación (el lanzador y el servidor de Node).
function Stop-Teamit {
    param([Parameter(Mandatory = $true)][string]$Carpeta)
    if (Get-ScheduledTask -TaskName $script:NombreTarea -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $script:NombreTarea -ErrorAction SilentlyContinue
    }
    $marcas = @(
        (Join-Path $Carpeta 'install\windows\iniciar-teamit.ps1'),
        (Join-Path $Carpeta 'src\index.js')
    )
    Get-CimInstance Win32_Process | Where-Object {
        $linea = $_.CommandLine
        $linea -and ($marcas | Where-Object { $linea.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# Espera a que el servidor conteste en su puerto.
function Wait-Teamit {
    param([int]$Puerto, [int]$Segundos = 60)
    $fin = (Get-Date).AddSeconds($Segundos)
    while ((Get-Date) -lt $fin) {
        try {
            $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Puerto/api/health" -UseBasicParsing -TimeoutSec 3
            if ($r.StatusCode -eq 200) { return $true }
        }
        catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Get-ConfiguracionTeamit {
    param([Parameter(Mandatory = $true)][string]$Carpeta)
    $ruta = Join-Path $Carpeta 'data\servicio.json'
    if (-not (Test-Path $ruta)) { throw "No encuentro $ruta. ¿Está instalado Teamit en $Carpeta?" }
    return (Get-Content $ruta -Raw | ConvertFrom-Json)
}

# Cuando Teamit no arranca: dice en qué estado está la tarea y enseña el final del registro.
function Show-DiagnosticoTeamit {
    param([Parameter(Mandatory = $true)][string]$Carpeta)
    $tarea = Get-ScheduledTask -TaskName $script:NombreTarea -ErrorAction SilentlyContinue
    if ($tarea) {
        $info = Get-ScheduledTaskInfo -TaskName $script:NombreTarea
        Write-Host ("Tarea '{0}': estado {1}, último resultado {2}, última ejecución {3}" -f $script:NombreTarea, $tarea.State, $info.LastTaskResult, $info.LastRunTime)
    }
    else {
        Write-Host "La tarea '$($script:NombreTarea)' no existe."
    }
    $registro = Join-Path $Carpeta 'data\logs\teamit.log'
    if (Test-Path $registro) {
        Write-Host '--- últimas líneas de data\logs\teamit.log ---'
        Get-Content $registro -Tail 20
    }
    else {
        Write-Host 'No existe el registro: el lanzador no llegó a ejecutarse.'
    }
}
