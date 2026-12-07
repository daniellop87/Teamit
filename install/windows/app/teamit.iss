; Instalador de Teamit para Windows (Inno Setup 6).
; Lo construye install\windows\app\construir.ps1 (en GitHub Actions o en cualquier Windows con Inno Setup):
;   ISCC /DAppVersion=0.2.0 /DStage=C:\...\build\stage /DOutDir=C:\...\build teamit.iss
;
; Se instala para el usuario que lo ejecuta, sin pedir permisos de administrador:
;   programa  %LOCALAPPDATA%\Programs\Teamit   (se sustituye entero en cada actualización)
;   datos     %LOCALAPPDATA%\Teamit            (base de datos, vault, copias, registro; no se tocan al actualizar ni al desinstalar)

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Stage
  #define Stage "..\..\..\build\stage"
#endif
#ifndef OutDir
  #define OutDir "..\..\..\build"
#endif

[Setup]
AppId={{6E0B0B5C-5F3A-4C6E-9A6B-7E3C1D2A9F41}
AppName=Teamit
AppVersion={#AppVersion}
AppVerName=Teamit {#AppVersion}
AppPublisher=Teamit
AppPublisherURL=https://github.com/daniellop87/Teamit
AppSupportURL=https://github.com/daniellop87/Teamit
DefaultDirName={autopf}\Teamit
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutDir}
OutputBaseFilename=TeamitSetup
SetupIconFile=teamit.ico
UninstallDisplayIcon={app}\Teamit.exe
UninstallDisplayName=Teamit
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=no
CloseApplications=no
VersionInfoVersion={#AppVersion}
VersionInfoProductName=Teamit
VersionInfoDescription=Instalador de Teamit

[Languages]
Name: "es"; MessagesFile: "compiler:Languages\Spanish.isl"

[Tasks]
Name: "autostart"; Description: "Iniciar Teamit al encender el equipo (recomendado: el equipo trabaja y vigila aunque no abras la ventana)"; GroupDescription: "Arranque:"
Name: "desktopicon"; Description: "Crear un acceso directo en el escritorio"; GroupDescription: "Accesos directos:"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Teamit"; Filename: "{app}\Teamit.exe"; Comment: "Tu equipo de IT formado por agentes de IA"
Name: "{autodesktop}\Teamit"; Filename: "{app}\Teamit.exe"; Comment: "Tu equipo de IT formado por agentes de IA"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Teamit"; ValueData: """{app}\Teamit.exe"" --background"; Tasks: autostart; Check: TouchAutostart
Root: HKCU; Subkey: "Software\Teamit"; Flags: uninsdeletekey

[Run]
Filename: "{app}\Teamit.exe"; Description: "Abrir Teamit ahora"; Flags: nowait postinstall skipifsilent
; Actualización lanzada desde el propio Teamit (instalación silenciosa): se vuelve a abrir al terminar.
Filename: "{app}\Teamit.exe"; Parameters: "--background"; Flags: nowait; Check: WantsRelaunch

[Code]
const
  OldTaskName = 'Teamit';
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';

var
  Upgrading: Boolean;

function InitializeSetup(): Boolean;
begin
  Result := IsWin64;
  if not Result then
    SuppressibleMsgBox('Teamit necesita un Windows de 64 bits.', mbError, MB_OK, IDOK);
end;

{ Una actualización silenciosa (la que lanza el propio Teamit) no cambia lo que la persona eligió en
  «Iniciar con Windows» desde el icono; una instalación con asistente sigue la casilla. }
function TouchAutostart(): Boolean;
begin
  Result := not (Upgrading and WizardSilent());
end;

function WantsRelaunch(): Boolean;
begin
  Result := ExpandConstant('{param:RELANZAR|0}') = '1';
end;

function DataDir(): String;
begin
  Result := ExpandConstant('{param:DATOS|}');
  if Result = '' then Result := ExpandConstant('{localappdata}\Teamit');
end;

{ La instalación antigua (scripts de PowerShell) arrancaba con una tarea programada llamada "Teamit". }
function OldTaskExists(): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(ExpandConstant('{sys}\schtasks.exe'), '/Query /TN "' + OldTaskName + '"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

{ Antes de copiar ficheros: si Teamit está en marcha, se le pide que se cierre y se espera. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  Upgrading := FileExists(ExpandConstant('{app}\Teamit.exe'));
  if Upgrading then
    Exec(ExpandConstant('{app}\Teamit.exe'), '--quit', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

{ Trae los datos de la instalación antigua y la desactiva. Quitar su tarea programada exige permisos de administrador:
  solo ese paso se ejecuta elevado (Windows lo pide). }
procedure MigrateOldInstall();
var
  ErrorCode: Integer;
  Params, OldDir: String;
  Wanted: Boolean;
begin
  OldDir := ExpandConstant('{param:ANTERIOR|}');
  if (OldDir = '') and not OldTaskExists() then exit;
  if WizardSilent() then
    Wanted := ExpandConstant('{param:MIGRAR|0}') = '1'
  else
    Wanted := MsgBox('En este equipo hay una instalación anterior de Teamit (la que arranca con una tarea programada).' + #13#10 + #13#10 +
      '¿Quieres traer sus datos a esta aplicación y desactivarla? Windows te pedirá permiso de administrador.' + #13#10 + #13#10 +
      'Si eliges No, ciérrala tú antes de abrir Teamit: las dos usan el mismo puerto.', mbConfirmation, MB_YESNO) = IDYES;
  if not Wanted then exit;
  Params := '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + ExpandConstant('{app}\migrar-a-la-app.ps1') + '" -Destino "' + DataDir() + '"';
  if OldDir <> '' then Params := Params + ' -Carpeta "' + OldDir + '"';
  if not ShellExec('runas', 'powershell.exe', Params, '', SW_HIDE, ewWaitUntilTerminated, ErrorCode) or (ErrorCode <> 0) then
    SuppressibleMsgBox('No se ha podido desactivar la instalación anterior (código ' + IntToStr(ErrorCode) + ').' + #13#10 +
      'Ciérrala a mano antes de abrir Teamit. Los detalles están en ' + DataDir() + '\migracion.log', mbError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if not WizardSilent() and not WizardIsTaskSelected('autostart') then
      RegDeleteValue(HKEY_CURRENT_USER, RunKey, 'Teamit');
    MigrateOldInstall();
  end;
end;

function InitializeUninstall(): Boolean;
var
  ResultCode: Integer;
begin
  if FileExists(ExpandConstant('{app}\Teamit.exe')) then
    Exec(ExpandConstant('{app}\Teamit.exe'), '--quit', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    RegDeleteValue(HKEY_CURRENT_USER, RunKey, 'Teamit');
  if (CurUninstallStep = usPostUninstall) and not UninstallSilent() then
    if DirExists(ExpandConstant('{localappdata}\Teamit')) then
      if MsgBox('Teamit se ha desinstalado. Tus datos (tickets, conversaciones, credenciales y copias de seguridad) siguen en:' + #13#10 + #13#10 +
        ExpandConstant('{localappdata}\Teamit') + #13#10 + #13#10 + '¿Borrarlos también? No se puede deshacer.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(ExpandConstant('{localappdata}\Teamit'), True, True, True);
end;
