<#
.SYNOPSIS
    Instala Teamit en este equipo y hace que arranque solo con Windows.

.DESCRIPTION
    - Comprueba Node (22.13 o superior) y Git; si faltan, los instala con winget.
    - Usa la carpeta donde está este repositorio (o la que indiques con -Carpeta).
    - Crea el usuario administrador (la contraseña se te pide aquí y no se guarda en ningún fichero).
    - Crea la tarea programada "Teamit": arranca al encender el equipo, sin esperar a que inicies sesión,
      y se reinicia sola si el servidor se cae. Si Windows no lo permite con tu cuenta (por ejemplo, una cuenta
      de Microsoft Entra), arranca al iniciar sesión.
    - Lo arranca, lo comprueba y abre el navegador.

    Teamit solo escucha en este equipo (127.0.0.1): no se abre ningún puerto hacia la red.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install\windows\instalar-teamit.ps1

.EXAMPLE
    # Con agentes reales de Claude Code y arranque al iniciar sesión en vez de al encender el equipo
    powershell -ExecutionPolicy Bypass -File .\install\windows\instalar-teamit.ps1 -Runtime claude -SoloAlIniciarSesion
#>
[CmdletBinding()]
param(
    # Carpeta de Teamit. Por defecto, la del repositorio desde el que ejecutas este script.
    [string]$Carpeta,
    [int]$Puerto = 3000,
    # mock = agentes simulados (no gasta nada); claude = agentes reales con Claude Code.
    [ValidateSet('mock', 'claude')][string]$Runtime = 'mock',
    # Carpeta (vacía) desde la que trabajan los agentes. Por defecto, data\trabajo dentro de Teamit.
    [string]$CarpetaAgentes,
    [string]$Usuario = 'admin',
    [string]$Repositorio = 'https://github.com/daniellop87/Teamit',
    [string]$Rama = 'main',
    # Arranca al iniciar sesión en Windows en vez de al encender el equipo (se usa solo si tu cuenta no permite lo segundo).
    [switch]$SoloAlIniciarSesion,
    # No abre el navegador al terminar.
    [switch]$SinNavegador
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'comun.ps1')

if (-not (Test-Administrador)) {
    throw 'Ejecuta PowerShell como administrador (clic derecho en PowerShell > Ejecutar como administrador) y vuelve a lanzar este script.'
}

Write-Host ''
Write-Host '== Instalación de Teamit ==' -ForegroundColor Cyan

# 1. Programas necesarios
Update-RutaDesdeRegistro
if (-not (Test-NodeValido)) {
    Install-ConWinget -Id 'OpenJS.NodeJS.LTS' -Nombre 'Node.js'
    if (-not (Test-NodeValido)) { throw 'No se pudo dejar Node 22.13 o superior disponible. Instálalo desde https://nodejs.org y vuelve a ejecutar.' }
}
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Install-ConWinget -Id 'Git.Git' -Nombre 'Git'
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'No se pudo instalar Git. Instálalo desde https://git-scm.com y vuelve a ejecutar.' }
}
$node = (Get-Command node).Source
Write-Host ("Node {0} en {1}" -f (& $node -v), $node)

# 2. Carpeta de Teamit
$raizRepo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Carpeta) {
    if (Test-Path (Join-Path $raizRepo 'src\index.js')) { $Carpeta = $raizRepo } else { $Carpeta = 'C:\Teamit' }
}
$Carpeta = [IO.Path]::GetFullPath($Carpeta)
Write-Host "Carpeta: $Carpeta"

# Si ya había una instalación en marcha, se para antes de tocar nada.
Stop-Teamit -Carpeta $Carpeta

if (Test-Path (Join-Path $Carpeta '.git')) {
    $cambios = & git -C $Carpeta status --porcelain
    if ($cambios) {
        Write-Warning 'Hay cambios locales sin guardar en esa carpeta: no la actualizo. Se instala lo que ya hay.'
    }
    else {
        Write-Host "Actualizando a la última versión de '$Rama'..."
        Invoke-Comprobado -Exe 'git' -Argumentos @('fetch', 'origin', $Rama) -Carpeta $Carpeta
        Invoke-Comprobado -Exe 'git' -Argumentos @('checkout', $Rama) -Carpeta $Carpeta
        Invoke-Comprobado -Exe 'git' -Argumentos @('pull', '--ff-only', 'origin', $Rama) -Carpeta $Carpeta
    }
}
elseif (-not (Test-Path (Join-Path $Carpeta 'src\index.js'))) {
    Write-Host "Descargando Teamit en $Carpeta..."
    Invoke-Comprobado -Exe 'git' -Argumentos @('clone', '--branch', $Rama, $Repositorio, $Carpeta) -Carpeta (Split-Path -Parent $Carpeta)
}
if (-not (Test-Path (Join-Path $Carpeta 'install\windows\iniciar-teamit.ps1'))) {
    throw "La carpeta $Carpeta no tiene los scripts de instalación: actualiza el repositorio (git pull) y vuelve a ejecutar."
}

# 3. El puerto debe estar libre (la instalación anterior ya se ha parado)
$ocupado = Get-NetTCPConnection -LocalPort $Puerto -State Listen -ErrorAction SilentlyContinue
if ($ocupado) {
    throw "El puerto $Puerto ya lo usa otro programa. Cierra la ventana donde tengas Teamit abierto con 'npm start', o elige otro con -Puerto."
}

# 4. Ajustes del servicio
if (-not $CarpetaAgentes) { $CarpetaAgentes = Join-Path $Carpeta 'data\trabajo' }
$CarpetaAgentes = [IO.Path]::GetFullPath($CarpetaAgentes)
New-Item -ItemType Directory -Force -Path (Join-Path $Carpeta 'data') | Out-Null
New-Item -ItemType Directory -Force -Path $CarpetaAgentes | Out-Null
$ajustes = [ordered]@{
    puerto          = $Puerto
    runtime         = $Runtime
    carpeta_agentes = $CarpetaAgentes
    node            = $node
}
$ajustes | ConvertTo-Json | Set-Content -Path (Join-Path $Carpeta 'data\servicio.json') -Encoding UTF8

# 5. Primer administrador (solo si todavía no hay base de datos)
$baseDatos = Join-Path $Carpeta 'data\teamit.db'
if (Test-Path $baseDatos) {
    Write-Host 'Ya existe la base de datos: se conservan los usuarios y no se pide contraseña.'
}
else {
    function ConvertFrom-TextoSeguro {
        param([System.Security.SecureString]$Texto)
        $puntero = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Texto)
        try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($puntero) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($puntero) }
    }
    $clave = $null
    for ($intento = 1; ($intento -le 3) -and (-not $clave); $intento++) {
        $uno = ConvertFrom-TextoSeguro (Read-Host "Elige la contraseña del usuario '$Usuario' (mínimo 12 caracteres)" -AsSecureString)
        if ($uno.Length -lt 12) { Write-Warning 'Es demasiado corta.'; continue }
        $dos = ConvertFrom-TextoSeguro (Read-Host 'Repítela' -AsSecureString)
        if ($uno -ne $dos) { Write-Warning 'No coinciden.'; continue }
        $clave = $uno
    }
    if (-not $clave) { throw 'No se pudo fijar una contraseña válida. Vuelve a ejecutar el script.' }
    $env:TEAMIT_NEW_PASSWORD = $clave
    try {
        Invoke-Comprobado -Exe $node -Argumentos @('--no-warnings', 'src\cli.js', 'create-user', $Usuario, 'admin') -Carpeta $Carpeta
    }
    finally {
        Remove-Item Env:\TEAMIT_NEW_PASSWORD -ErrorAction SilentlyContinue
        $clave = $null; $uno = $null; $dos = $null
    }
}

# 6. Tarea programada: arranca con el equipo y se reinicia si falla
$usuarioWindows = "$env:USERDOMAIN\$env:USERNAME"
$lanzador = Join-Path $Carpeta 'install\windows\iniciar-teamit.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$argumentosTarea = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $lanzador + '"'
$accion = New-ScheduledTaskAction -Execute $powershell -Argument $argumentosTarea -WorkingDirectory $Carpeta
$opciones = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

# Tipo 'S4U': arranca al encender el equipo, sin sesión iniciada y sin guardar tu contraseña.
# Tipo 'Interactive': arranca cuando inicias sesión en Windows.
function Register-TareaTeamit {
    param([string]$Tipo)
    $disparadores = @()
    if (($Tipo -eq 'S4U') -and (-not $SoloAlIniciarSesion)) { $disparadores += New-ScheduledTaskTrigger -AtStartup }
    $disparadores += New-ScheduledTaskTrigger -AtLogOn -User $usuarioWindows
    $principal = New-ScheduledTaskPrincipal -UserId $usuarioWindows -LogonType $Tipo -RunLevel Limited
    Register-ScheduledTask -TaskName $script:NombreTarea -Action $accion -Trigger $disparadores -Settings $opciones -Principal $principal `
        -Description 'Teamit: equipo de IT de agentes de IA. Arranca el servidor en 127.0.0.1.' -Force | Out-Null
}

# Con una cuenta de Microsoft Entra (AzureAD\...), Windows registra la tarea sin sesión iniciada pero no llega a arrancarla:
# en ese caso se usa directamente el arranque al iniciar sesión.
$tipoTarea = 'S4U'
if (($env:USERDOMAIN -eq 'AzureAD') -or $SoloAlIniciarSesion) { $tipoTarea = 'Interactive' }
Register-TareaTeamit -Tipo $tipoTarea
Write-Host ("Tarea programada '{0}' creada (usuario {1})." -f $script:NombreTarea, $usuarioWindows)

# 7. Acceso directo en el escritorio
$escritorio = [Environment]::GetFolderPath('CommonDesktopDirectory')
$atajo = Join-Path $escritorio 'Teamit.url'
Set-Content -Path $atajo -Value ("[InternetShortcut]`r`nURL=http://127.0.0.1:{0}/" -f $Puerto) -Encoding ASCII

# 8. Arrancar y comprobar
Write-Host 'Arrancando Teamit...'
Start-ScheduledTask -TaskName $script:NombreTarea
$segundos = 90
if ($tipoTarea -eq 'S4U') { $segundos = 25 }
$funciona = Wait-Teamit -Puerto $Puerto -Segundos $segundos

if ((-not $funciona) -and ($tipoTarea -eq 'S4U')) {
    $resultado = (Get-ScheduledTaskInfo -TaskName $script:NombreTarea).LastTaskResult
    Write-Warning ("Windows no ha podido arrancar la tarea sin sesión iniciada (código {0}). Paso a arrancarla al iniciar sesión." -f $resultado)
    Stop-Teamit -Carpeta $Carpeta
    $tipoTarea = 'Interactive'
    Register-TareaTeamit -Tipo $tipoTarea
    Start-ScheduledTask -TaskName $script:NombreTarea
    $funciona = Wait-Teamit -Puerto $Puerto -Segundos 90
}

if ($funciona) {
    $cuando = 'al iniciar sesión en Windows'
    if ($tipoTarea -eq 'S4U') { $cuando = 'al encender el equipo, sin esperar a iniciar sesión' }
    Write-Host ''
    Write-Host 'Teamit está funcionando.' -ForegroundColor Green
    Write-Host ("  Dirección:     http://127.0.0.1:{0}/  (también en el escritorio: Teamit)" -f $Puerto)
    Write-Host ("  Usuario:       {0}" -f $Usuario)
    Write-Host ("  Arranca:       {0}" -f $cuando)
    Write-Host ("  Agentes:       {0}" -f $(if ($Runtime -eq 'claude') { 'reales (Claude Code)' } else { 'simulados (no gasta nada). Para usar los reales, vuelve a ejecutar con -Runtime claude' }))
    Write-Host ("  Registro:      {0}" -f (Join-Path $Carpeta 'data\logs\teamit.log'))
    Write-Host '  Para actualizarlo: install\windows\actualizar-teamit.ps1'
    if (-not $SinNavegador) { Start-Process ("http://127.0.0.1:{0}/" -f $Puerto) }
}
else {
    Write-Warning 'Teamit no ha contestado. Esto es lo que dice Windows y el registro:'
    Show-DiagnosticoTeamit -Carpeta $Carpeta
    exit 1
}
