# Construye el instalador de Teamit para Windows: build\TeamitSetup.exe
#
#   powershell -ExecutionPolicy Bypass -File install\windows\app\construir.ps1
#
# Hace falta, en un Windows de 64 bits:
#   - Node 22.13 o posterior en la ruta (se copia su node.exe dentro del instalador: quien instala Teamit no necesita Node).
#   - Inno Setup 6 (https://jrsoftware.org/isdl.php). Con -InstalarInnoSetup se instala solo si falta (lo usa GitHub Actions).
#   - Rust (cargo) para Teamit de escritorio (desktop\). Con -SinEscritorio se construye sin el.
# El compilador de C# es el que trae Windows (.NET Framework 4): no hay que instalar nada mas.
#
# GitHub Actions lo ejecuta en cada cambio (.github/workflows/windows-app.yml) y publica el resultado al llegar a main.
# (Sin tildes a proposito: Windows PowerShell 5.1 las estropea en ficheros sin marca UTF-8.)
param(
    [string]$Salida = '',
    [string]$Version = '',
    [switch]$InstalarInnoSetup,
    [switch]$SinInstalador,
    [switch]$SinEscritorio
)

$ErrorActionPreference = 'Stop'
$aqui = $PSScriptRoot
$raiz = (Resolve-Path (Join-Path $aqui '..\..\..')).Path
if (-not $Salida) { $Salida = Join-Path $raiz 'build' }
if (-not [IO.Path]::IsPathRooted($Salida)) { $Salida = Join-Path (Get-Location).Path $Salida }
$paquete = Get-Content (Join-Path $raiz 'package.json') -Raw
if (-not $Version) { $Version = ($paquete | ConvertFrom-Json).version }
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version no valida: $Version (se espera 1.2.3)" }

function Invoke-Paso {
    param([string]$Nombre, [scriptblock]$Accion)
    Write-Host "== $Nombre"
    & $Accion
    if ($LASTEXITCODE -ne 0) { throw "$Nombre ha fallado (codigo $LASTEXITCODE)" }
}

# ------------------------------------------------------------------ 1. lo que se instala
$stage = Join-Path $Salida 'stage'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'app'), (Join-Path $stage 'node') | Out-Null

foreach ($carpeta in @('src', 'public', 'migrations', 'bin', 'docs', 'mcp', 'scripts')) {
    Copy-Item (Join-Path $raiz $carpeta) (Join-Path $stage "app\$carpeta") -Recurse
}
# El servidor sirve el diseño nuevo (desktop\ui) en el navegador: también la pantalla de la primera cuenta.
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'app\desktop') | Out-Null
Copy-Item (Join-Path $raiz 'desktop\ui') (Join-Path $stage 'app\desktop\ui') -Recurse
Copy-Item (Join-Path $raiz 'README.md') (Join-Path $stage 'app\README.md')
# La version que ve la aplicacion es la del instalador (permite construir una version de prueba sin tocar package.json).
$paquete = ([regex]'("version"\s*:\s*")[^"]+(")').Replace($paquete, "`${1}$Version`${2}", 1)
[IO.File]::WriteAllText((Join-Path $stage 'app\package.json'), $paquete, (New-Object Text.UTF8Encoding($false)))
Copy-Item (Join-Path $aqui 'migrar-a-la-app.ps1') (Join-Path $stage 'migrar-a-la-app.ps1')

# Node: el mismo con el que se construye. Se comprueba que sirve y que es de 64 bits.
$node = (Get-Command node.exe -ErrorAction Stop).Source
$datosNode = (& $node -p "process.versions.node + ' ' + process.arch")
if ($LASTEXITCODE -ne 0) { throw 'No se pudo ejecutar node' }
$versionNode, $arquitectura = $datosNode.Trim().Split(' ')
$trozos = $versionNode.Split('.') | ForEach-Object { [int]$_ }
if (($trozos[0] -lt 22) -or (($trozos[0] -eq 22) -and ($trozos[1] -lt 13))) { throw "Hace falta Node 22.13 o posterior (hay $versionNode)" }
if ($arquitectura -ne 'x64') { throw "Hace falta un Node de 64 bits (x64); el de la ruta es $arquitectura" }
Copy-Item $node (Join-Path $stage 'node\node.exe')
$licencia = Join-Path (Split-Path $node) 'LICENSE'
if (Test-Path $licencia) { Copy-Item $licencia (Join-Path $stage 'node\LICENSE') }
Write-Host "== Node $versionNode ($arquitectura) incluido"

# ------------------------------------------------------------------ 2. Teamit.exe
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'No encuentro el compilador de C# de Windows (.NET Framework 4)' }
$versionCs = Join-Path $Salida 'Version.cs'
$lineas = @(
    "[assembly: System.Reflection.AssemblyVersion(""$Version.0"")]",
    "[assembly: System.Reflection.AssemblyFileVersion(""$Version.0"")]",
    "[assembly: System.Reflection.AssemblyInformationalVersion(""$Version"")]"
)
[IO.File]::WriteAllLines($versionCs, $lineas)
Invoke-Paso 'Compilar Teamit.exe' {
    & $csc /nologo /target:winexe /optimize+ /platform:anycpu /codepage:65001 /warnaserror- `
        "/out:$(Join-Path $stage 'Teamit.exe')" `
        "/win32icon:$(Join-Path $aqui 'teamit.ico')" `
        "/win32manifest:$(Join-Path $aqui 'Teamit.manifest')" `
        /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
        (Join-Path $aqui 'Teamit.cs') $versionCs
}

# ------------------------------------------------------------------ 3. Teamit de escritorio (presencia, barra flotante y misiones)
if (-not $SinEscritorio) {
    if (-not (Get-Command cargo.exe -ErrorAction SilentlyContinue)) { throw 'Falta Rust (cargo) para Teamit de escritorio: instalalo desde https://rustup.rs o usa -SinEscritorio.' }
    $manifiesto = Join-Path $raiz 'desktop\Cargo.toml'
    Invoke-Paso 'Compilar Teamit de escritorio' { & cargo.exe build --release --locked --manifest-path $manifiesto }
    New-Item -ItemType Directory -Force -Path (Join-Path $stage 'escritorio') | Out-Null
    Copy-Item (Join-Path $raiz 'desktop\target\release\teamit-desktop.exe') (Join-Path $stage 'escritorio\TeamitEscritorio.exe')
    Write-Host ("== Teamit de escritorio incluido ({0:N1} MB)" -f ((Get-Item (Join-Path $stage 'escritorio\TeamitEscritorio.exe')).Length / 1MB))
}

if ($SinInstalador) {
    Write-Host "Hecho (sin instalador): $stage"
    exit 0
}

# ------------------------------------------------------------------ 4. el instalador
function Find-InnoSetup {
    $candidatos = @()
    if (${env:ProgramFiles(x86)}) { $candidatos += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe') }
    if ($env:ProgramFiles) { $candidatos += (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe') }
    if ($env:LOCALAPPDATA) { $candidatos += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe') }
    foreach ($c in $candidatos) { if (Test-Path $c) { return $c } }
    $orden = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($orden) { return $orden.Source }
    return $null
}
$iscc = Find-InnoSetup
if ((-not $iscc) -and $InstalarInnoSetup) {
    if (Get-Command choco.exe -ErrorAction SilentlyContinue) {
        Invoke-Paso 'Instalar Inno Setup' { & choco.exe install innosetup -y --no-progress | Out-Host }
    }
    elseif (Get-Command winget.exe -ErrorAction SilentlyContinue) {
        Invoke-Paso 'Instalar Inno Setup' { & winget.exe install --id JRSoftware.InnoSetup -e --silent --accept-package-agreements --accept-source-agreements | Out-Host }
    }
    $iscc = Find-InnoSetup
}
if (-not $iscc) { throw 'Falta Inno Setup 6. Instalalo desde https://jrsoftware.org/isdl.php o ejecuta este script con -InstalarInnoSetup.' }

Invoke-Paso 'Construir el instalador' {
    & $iscc /Qp "/DAppVersion=$Version" "/DStage=$stage" "/DOutDir=$Salida" (Join-Path $aqui 'teamit.iss') | Out-Host
}
$instalador = Join-Path $Salida 'TeamitSetup.exe'
if (-not (Test-Path $instalador)) { throw "El instalador no se ha generado: $instalador" }
$huella = (Get-FileHash $instalador -Algorithm SHA256).Hash.ToLower()
"$huella  TeamitSetup.exe" | Set-Content -Path (Join-Path $Salida 'TeamitSetup.exe.sha256') -Encoding ASCII
Write-Host ("Hecho: {0} ({1:N1} MB, version {2})" -f $instalador, ((Get-Item $instalador).Length / 1MB), $Version)
Write-Host "SHA-256: $huella"
