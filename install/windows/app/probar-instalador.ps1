# Prueba el instalador de Teamit de principio a fin en un Windows de verdad. Lo ejecuta GitHub Actions tras construirlo.
#
#   powershell -ExecutionPolicy Bypass -File install\windows\app\probar-instalador.ps1 -Instalador build\TeamitSetup.exe -InstaladorNuevo build-nueva\TeamitSetup.exe
#
# OJO: instala y desinstala Teamit de verdad para el usuario que lo ejecuta, y registra una tarea programada de prueba.
# Esta pensado para una maquina de usar y tirar; no lo lances en un equipo donde ya uses Teamit.
# (Sin tildes a proposito: Windows PowerShell 5.1 las estropea en ficheros sin marca UTF-8.)
param(
    [Parameter(Mandatory = $true)][string]$Instalador,
    [string]$InstaladorNuevo = '',
    [int]$Puerto = 3917,
    [switch]$SinMigracion
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Instalador = (Resolve-Path $Instalador).Path
if ($InstaladorNuevo) { $InstaladorNuevo = (Resolve-Path $InstaladorNuevo).Path }

$programa = Join-Path $env:LOCALAPPDATA 'Programs\Teamit'
$exe = Join-Path $programa 'Teamit.exe'
$temporal = Join-Path ([IO.Path]::GetTempPath()) ('teamit-prueba-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$datos = Join-Path $temporal 'datos'
$registro = Join-Path $datos 'logs\teamit.log'
$claveInicio = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$claveDesinstalar = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{6E0B0B5C-5F3A-4C6E-9A6B-7E3C1D2A9F41}_is1'
$menuInicio = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Teamit.lnk'
$escritorio = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Teamit.lnk'
$clave = 'Prueba-del-instalador-2026'
New-Item -ItemType Directory -Force -Path $temporal | Out-Null

function Assert {
    param($Condicion, [string]$Mensaje)
    if (-not $Condicion) { throw "FALLO: $Mensaje" }
    Write-Host "  ok  $Mensaje"
}
function Get-Salud {
    param([int]$EnPuerto = $Puerto)
    try { return Invoke-RestMethod -Uri "http://127.0.0.1:$EnPuerto/api/health" -TimeoutSec 3 } catch { return $null }
}
function Wait-Salud {
    param([int]$Segundos = 120, [string]$Version = '', [int]$EnPuerto = $Puerto)
    $fin = (Get-Date).AddSeconds($Segundos)
    while ((Get-Date) -lt $fin) {
        $s = Get-Salud -EnPuerto $EnPuerto
        if ($s -and ($s.app -eq 'teamit') -and ((-not $Version) -or ($s.version -eq $Version))) { return $s }
        Start-Sleep -Milliseconds 500
    }
    return $null
}
function Get-ProcesosTeamit {
    @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($programa, [StringComparison]::OrdinalIgnoreCase) })
}
function Wait-SinProcesos {
    param([int]$Segundos = 40)
    $fin = (Get-Date).AddSeconds($Segundos)
    while ((Get-Date) -lt $fin) {
        if ((Get-ProcesosTeamit).Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function Wait-Registro {
    param([string]$Patron, [int]$Desde = 0, [int]$Segundos = 60, [string]$Fichero = $registro)
    $fin = (Get-Date).AddSeconds($Segundos)
    while ((Get-Date) -lt $fin) {
        if (Test-Path $Fichero) {
            $lineas = @(Get-Content $Fichero -Encoding UTF8)
            if ($lineas.Count -gt $Desde) {
                $nuevas = $lineas[$Desde..($lineas.Count - 1)]
                if ($nuevas | Where-Object { $_ -match $Patron }) { return $true }
            }
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function Get-LineasRegistro {
    if (Test-Path $registro) { return @(Get-Content $registro -Encoding UTF8).Count }
    return 0
}
function Invoke-Proceso {
    # Arranca un programa y espera SOLO a ese proceso, con limite de tiempo. (La espera normal de PowerShell incluye a los procesos
    # que el programa deje en marcha, y el instalador deja Teamit abierto: la prueba se quedaria esperando para siempre.)
    param([string]$Fichero, [string[]]$Argumentos = @(), [int]$Segundos = 300)
    if ($Argumentos.Count) { $p = Start-Process -FilePath $Fichero -ArgumentList $Argumentos -PassThru }
    else { $p = Start-Process -FilePath $Fichero -PassThru }
    $null = $p.Handle
    if (-not $p.WaitForExit($Segundos * 1000)) {
        try { $p.Kill() } catch { }
        throw "FALLO: $Fichero $($Argumentos -join ' ') no ha terminado en $Segundos segundos"
    }
    return $p.ExitCode
}
function Invoke-Instalador {
    param([string]$Fichero, [string[]]$Opciones = @(), [string]$Nombre = 'instalar')
    $log = Join-Path $temporal "$Nombre.log"
    $lista = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$log`"") + $Opciones
    $codigo = Invoke-Proceso $Fichero $lista
    if ($codigo -ne 0) {
        if (Test-Path $log) { Get-Content $log -Tail 60 | Write-Host }
        throw "FALLO: $Nombre ha terminado con codigo $codigo"
    }
}
function Invoke-Api {
    param([string]$Metodo, [string]$Ruta, $Cuerpo = $null, $Sesion = $null, [int]$EnPuerto = $Puerto)
    $peticion = @{ Uri = "http://127.0.0.1:$EnPuerto$Ruta"; Method = $Metodo; TimeoutSec = 20 }
    if ($null -ne $Cuerpo) { $peticion.Body = ($Cuerpo | ConvertTo-Json -Compress); $peticion.ContentType = 'application/json' }
    if ($Sesion) { $peticion.WebSession = $Sesion }
    try { return @{ estado = 200; cuerpo = (Invoke-RestMethod @peticion) } }
    catch {
        $respuesta = $_.Exception.Response
        if ($respuesta) { return @{ estado = [int]$respuesta.StatusCode; cuerpo = $null } }
        throw
    }
}
function Show-Diagnostico {
    Write-Host '--- registro de Teamit ---'
    if (Test-Path $registro) { Get-Content $registro -Tail 80 -Encoding UTF8 | Write-Host }
    Write-Host '--- procesos ---'
    Get-ProcesosTeamit | ForEach-Object { Write-Host ("{0} {1}" -f $_.ProcessId, $_.CommandLine) }
}

$env:TEAMIT_HOME = $datos
$env:PORT = "$Puerto"
$env:TEAMIT_SETUP_TOKEN = 'codigo-de-prueba-0123456789abcdef'
$env:TEAMIT_NO_BROWSER = '1'

try {
    $instalada = $null

    Write-Host '== 1. Instalacion silenciosa, sin permisos de administrador'
    Assert (-not (Test-Path $exe)) 'el equipo empieza sin Teamit'
    Invoke-Instalador $Instalador
    Assert (Test-Path $exe) 'Teamit.exe esta en la carpeta de programas del usuario'
    Assert (Test-Path (Join-Path $programa 'node\node.exe')) 'incluye su propio Node'
    Assert (Test-Path (Join-Path $programa 'app\src\index.js')) 'incluye la aplicacion'
    Assert (Test-Path (Join-Path $programa 'app\bin\tvm.mjs')) 'incluye la orden de las maquinas virtuales'
    Assert (Test-Path (Join-Path $programa 'escritorio\TeamitEscritorio.exe')) 'incluye Teamit de escritorio (presencia y barra flotante)'
    Assert (Test-Path $menuInicio) 'acceso directo en el menu Inicio'
    Assert (Test-Path $escritorio) 'acceso directo en el escritorio'
    $inicio = (Get-ItemProperty $claveInicio -ErrorAction SilentlyContinue).Teamit
    Assert ($inicio -eq "`"$exe`" --background") 'arranca con Windows (sin abrir ventana)'
    $ficha = Get-ItemProperty $claveDesinstalar -ErrorAction SilentlyContinue
    Assert ($ficha -and $ficha.DisplayName -eq 'Teamit') 'aparece en Aplicaciones instaladas'
    $instalada = [string]$ficha.DisplayVersion
    Assert ($instalada -match '^\d+\.\d+\.\d+$') "con su version ($instalada)"
    Assert ((Get-Item $exe).VersionInfo.FileVersion -eq "$instalada.0") 'el ejecutable lleva la misma version'
    Assert ((Get-ProcesosTeamit).Count -eq 0) 'una instalacion silenciosa no arranca nada por su cuenta'

    Write-Host '== 2. Primer arranque'
    Start-Process -FilePath $exe -ArgumentList '--background'
    $salud = Wait-Salud
    if (-not $salud) { Show-Diagnostico }
    Assert $salud 'el servidor responde'
    # Teamit de escritorio necesita una sesion con escritorio y WebView2: si este Windows no la tiene, se anota y se sigue.
    $fin = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $fin -and -not (Get-ProcesosTeamit | Where-Object { $_.Name -eq 'TeamitEscritorio.exe' })) { Start-Sleep -Milliseconds 500 }
    if (Get-ProcesosTeamit | Where-Object { $_.Name -eq 'TeamitEscritorio.exe' }) { Write-Host '   ok: el lanzador arranca Teamit de escritorio' }
    else { Write-Host '   (Teamit de escritorio no sigue en marcha en este Windows; se comprueba solo que se instala)' }
    Assert ($salud.version -eq $instalada) 'con la version instalada'
    Assert ($salud.setup -eq $true) 'y pide crear la primera cuenta'
    Assert (Test-Path (Join-Path $datos 'data\teamit.db')) 'los datos van a la carpeta de datos, no a la del programa'
    Assert (-not (Test-Path (Join-Path $programa 'data'))) 'la carpeta del programa queda limpia'
    $malo = Invoke-Api POST '/api/setup' @{ token = 'no-es-el-codigo'; username = 'admin'; password = $clave }
    Assert ($malo.estado -eq 403) 'sin el codigo de instalacion no se puede crear la cuenta'
    $alta = Invoke-RestMethod -Uri "http://127.0.0.1:$Puerto/api/setup" -Method POST -ContentType 'application/json' -SessionVariable navegador `
        -Body (@{ token = $env:TEAMIT_SETUP_TOKEN; username = 'admin'; password = $clave } | ConvertTo-Json -Compress)
    Assert ($alta.user.username -eq 'admin') 'la cuenta se crea desde el navegador, con la sesion ya iniciada'
    $sistema = Invoke-Api GET '/api/system' -Sesion $navegador
    Assert ($sistema.estado -eq 200 -and $sistema.cuerpo.supervised -and $sistema.cuerpo.can_save) 'los ajustes se pueden cambiar desde la pantalla'
    Assert ($sistema.cuerpo.settings.runtime -eq 'mock') 'empieza en modo demostracion (no gasta)'
    Assert ((Invoke-Api GET '/api/local/summary').estado -eq 404) 'el resumen para el icono no se da sin su codigo'

    Write-Host '== 3. Una sola copia; abrirlo otra vez ensena la ventana'
    $antes = Get-LineasRegistro
    Assert ((Invoke-Proceso $exe @() -Segundos 20) -eq 0) 'la segunda copia termina enseguida'
    Assert (Wait-Registro -Patron '\[lanzador\] ventana: Teamit de escritorio' -Desde $antes) 'y la primera abre la ventana de Teamit de escritorio (nunca la version web)'
    Assert (@(Get-ProcesosTeamit | Where-Object { $_.Name -eq 'Teamit.exe' }).Count -eq 1) 'sigue habiendo un solo Teamit'
    Assert (@(Get-ProcesosTeamit | Where-Object { $_.Name -eq 'node.exe' }).Count -eq 1) 'y un solo servidor'

    Write-Host '== 4. Guardar ajustes reinicia el servidor y los conserva'
    $antes = Get-LineasRegistro
    $guardar = Invoke-Api PUT '/api/system/settings' @{ budget_usd_month = 25 } -Sesion $navegador
    Assert ($guardar.estado -eq 200 -and $guardar.cuerpo.restarting) 'el servidor avisa de que se reinicia'
    Assert (Wait-Registro -Patron 'ha terminado con .* 75$' -Desde $antes) 'el lanzador ve la peticion de reinicio'
    Assert (Wait-Salud -Segundos 60) 'y lo vuelve a arrancar'
    $sistema = Invoke-Api GET '/api/system' -Sesion $navegador
    Assert ($sistema.estado -eq 200) 'la sesion sigue valida tras el reinicio'
    Assert ([double]$sistema.cuerpo.settings.budget_usd_month -eq 25) 'con el ajuste aplicado'
    Assert ((Get-Content (Join-Path $datos 'data\ajustes.json') -Raw) -match '"budget_usd_month"') 'y guardado en la carpeta de datos'

    Write-Host '== 5. Si el servidor se cae, el lanzador lo levanta'
    $antes = Get-LineasRegistro
    Get-ProcesosTeamit | Where-Object { $_.Name -eq 'node.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    Assert (Wait-Registro -Patron 'el servidor ha terminado' -Desde $antes) 'el lanzador nota la caida'
    Assert (Wait-Salud -Segundos 60) 'y el servidor vuelve solo'

    if ($InstaladorNuevo) {
        Write-Host '== 6. Actualizacion sobre la marcha (como la lanza el propio Teamit)'
        # La persona quito "Iniciar con Windows" desde el icono: una actualizacion silenciosa no debe volver a ponerlo.
        Remove-ItemProperty -Path $claveInicio -Name 'Teamit'
        Invoke-Instalador $InstaladorNuevo -Opciones @('/RELANZAR=1') -Nombre 'actualizar'
        $nueva = [string](Get-ItemProperty $claveDesinstalar).DisplayVersion
        Assert ($nueva -ne $instalada) "se instala la version nueva ($nueva)"
        $salud = Wait-Salud -Version $nueva
        if (-not $salud) { Show-Diagnostico }
        Assert $salud 'Teamit vuelve a abrirse solo con la version nueva'
        Assert (-not $salud.setup) 'sin pedir otra vez la cuenta'
        $sistema = Invoke-Api GET '/api/system' -Sesion $navegador
        Assert ($sistema.estado -eq 200 -and [double]$sistema.cuerpo.settings.budget_usd_month -eq 25) 'los datos, la sesion y los ajustes siguen ahi'
        Assert (-not (Get-ItemProperty $claveInicio -ErrorAction SilentlyContinue).Teamit) 'y respeta que se quito el inicio con Windows'
        Assert (@(Get-ProcesosTeamit | Where-Object { $_.Name -eq 'Teamit.exe' }).Count -eq 1) 'queda un solo Teamit en marcha'
        $instalada = $nueva
    }

    Write-Host '== 7. Cierre ordenado'
    Assert ((Invoke-Proceso $exe @('--quit') -Segundos 60) -eq 0) 'Teamit.exe --quit espera a que se cierre'
    Assert (Wait-SinProcesos) 'no queda ningun proceso'
    Assert (-not (Get-Salud)) 'el servidor ya no responde'
    Assert (Wait-Registro -Patron 'Teamit cerrado' -Segundos 5) 'y queda anotado en el registro'

    Write-Host '== 8. Desinstalar conserva los datos'
    $desinstalador = Join-Path $programa 'unins000.exe'
    Assert (Test-Path $desinstalador) 'hay desinstalador'
    Assert ((Invoke-Proceso $desinstalador @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART')) -eq 0) 'la desinstalacion termina bien'
    $fin = (Get-Date).AddSeconds(30)
    while ((Test-Path $exe) -and ((Get-Date) -lt $fin)) { Start-Sleep -Milliseconds 500 }
    Assert (-not (Test-Path $exe)) 'el programa desaparece'
    Assert (-not (Test-Path $menuInicio)) 'y sus accesos directos'
    Assert (-not (Test-Path $escritorio)) 'tambien el del escritorio'
    Assert (-not (Get-ItemProperty $claveInicio -ErrorAction SilentlyContinue).Teamit) 'ya no arranca con Windows'
    Assert (-not (Test-Path $claveDesinstalar)) 'ya no aparece en Aplicaciones instaladas'
    Assert (Test-Path (Join-Path $datos 'data\teamit.db')) 'los datos siguen en su carpeta'

    if (-not $SinMigracion) {
        Write-Host '== 9. Venir de la instalacion antigua (scripts + tarea programada)'
        $antigua = Join-Path $temporal 'antigua'
        $datosNuevos = Join-Path $temporal 'datos-migrados'
        New-Item -ItemType Directory -Force -Path (Join-Path $antigua 'install\windows') | Out-Null
        Copy-Item (Join-Path $datos 'data') (Join-Path $antigua 'data') -Recurse
        Remove-Item (Join-Path $antigua 'data\ajustes.json') -Force
        New-Item -ItemType Directory -Force -Path (Join-Path $antigua 'data\logs') | Out-Null
        'registro antiguo' | Set-Content (Join-Path $antigua 'data\logs\teamit.log')
        (@{ puerto = ($Puerto + 1); runtime = 'mock'; carpeta_agentes = (Join-Path $antigua 'data\trabajo'); node = 'node' } | ConvertTo-Json) | Set-Content (Join-Path $antigua 'data\servicio.json') -Encoding ASCII
        '# lanzador antiguo de pega' | Set-Content (Join-Path $antigua 'install\windows\iniciar-teamit.ps1')
        $accion = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"{0}`"" -f (Join-Path $antigua 'install\windows\iniciar-teamit.ps1'))
        Register-ScheduledTask -TaskName 'Teamit' -Action $accion -Trigger (New-ScheduledTaskTrigger -AtStartup) -Force | Out-Null
        Assert (Get-ScheduledTask -TaskName 'Teamit' -ErrorAction SilentlyContinue) 'hay una instalacion antigua con su tarea programada'

        Invoke-Instalador $Instalador -Opciones @('/MIGRAR=1', "/DATOS=`"$datosNuevos`"") -Nombre 'migrar'
        $nota = Join-Path $datosNuevos 'migracion.log'
        if (Test-Path $nota) { Get-Content $nota | Write-Host }
        Assert ((Test-Path $nota) -and ((Get-Content $nota -Raw) -match 'Hecho')) 'la migracion termina bien'
        Assert (-not (Get-ScheduledTask -TaskName 'Teamit' -ErrorAction SilentlyContinue)) 'la tarea programada antigua desaparece'
        Assert (Test-Path (Join-Path $datosNuevos 'data\teamit.db')) 'los datos pasan a la carpeta de la aplicacion'
        Assert (-not (Test-Path (Join-Path $datosNuevos 'data\servicio.json'))) 'sin el fichero del servicio antiguo'
        Assert (-not (Test-Path (Join-Path $datosNuevos 'data\logs'))) 'ni sus registros'
        Assert ((Get-Content (Join-Path $datosNuevos 'data\ajustes.json') -Raw) -match ('"port"\s*:\s*' + ($Puerto + 1))) 'y conserva el puerto que tenia'
        Assert (Test-Path (Join-Path $antigua 'data\teamit.db')) 'la carpeta antigua no se borra'

        $env:TEAMIT_HOME = $datosNuevos
        Remove-Item Env:\PORT
        $registro = Join-Path $datosNuevos 'logs\teamit.log'
        Start-Process -FilePath $exe -ArgumentList '--background'
        $salud = Wait-Salud -EnPuerto ($Puerto + 1)
        if (-not $salud) { Show-Diagnostico }
        Assert $salud 'la aplicacion arranca en el puerto de la instalacion antigua'
        Assert (-not $salud.setup) 'con la cuenta que ya existia'
        $entrar = Invoke-Api POST '/api/auth/login' @{ username = 'admin'; password = $clave } -EnPuerto ($Puerto + 1)
        Assert ($entrar.estado -eq 200) 'y se entra con la contrasena de siempre'
        Assert (((Invoke-Proceso $exe @('--quit') -Segundos 60) -eq 0) -and (Wait-SinProcesos)) 'cierre ordenado'
        Assert ((Invoke-Proceso (Join-Path $programa 'unins000.exe') @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART')) -eq 0) 'y desinstalacion'
    }

    Write-Host ''
    Write-Host 'TODO BIEN: el instalador funciona de principio a fin.'
}
catch {
    Write-Host ''
    Write-Host $_.Exception.Message
    Show-Diagnostico
    Get-ChildItem $temporal -Filter '*.log' -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "--- $($_.Name) (final) ---"; Get-Content $_.FullName -Tail 40 | Write-Host }
    # Que no quede nada en marcha ni registrado si la prueba se corta a medias.
    if (Test-Path $exe) { try { $null = Invoke-Proceso $exe @('--quit') -Segundos 40 } catch { } }
    Get-ProcesosTeamit | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Unregister-ScheduledTask -TaskName 'Teamit' -Confirm:$false -ErrorAction SilentlyContinue
    exit 1
}
