; Script InnoSetup para OnliDesk Remote (Acesso Remoto puro — sem monitoramento)
; Gera: OnliDesk-<AppVersion>-Setup.exe (Windows x64)

#ifndef ReleaseDir
  #define ReleaseDir "..\..\flutter\build\windows\x64\runner\Release"
#endif
#ifndef AppVersion
  #define AppVersion "1.4.6"
#endif
#define AppExe "OnliDesk.exe"

[Setup]
AppId={{com.onlitec.onlidesk.remote}}
AppName=OnliDesk Remote
AppVersion={#AppVersion}
AppVerName=OnliDesk Remote v{#AppVersion}
AppPublisher=Onlitec Solucoes
AppPublisherURL=https://remote.onlitec.com.br/
AppSupportURL=https://remote.onlitec.com.br/
AppUpdatesURL=https://github.com/onlitec/OnliDeskRemote/releases
DefaultDirName={commonpf}\OnliDesk
DefaultGroupName=OnliDesk
DisableProgramGroupPage=yes
LicenseFile=..\..\LICENCE
OutputDir=.
OutputBaseFilename=OnliDesk-{#AppVersion}-Setup
SetupIconFile=..\..\res\icon.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64
ArchitecturesAllowed=x64
PrivilegesRequired=admin
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce
Name: "installservice"; Description: "Instalar como servico do Windows (acesso nao supervisionado)"; GroupDescription: "Acesso Remoto:"; Flags: checkedonce

[Files]
Source: "{#ReleaseDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
Name: "{commonappdata}\OnliDesk"; Permissions: users-modify admins-full system-full

[Icons]
Name: "{group}\OnliDesk Remote"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\OnliDesk Remote"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Parameters: "--install-service"; StatusMsg: "Instalando servico OnliDesk..."; Flags: runhidden waituntilterminated; Tasks: installservice
Filename: "{app}\{#AppExe}"; Description: "Abrir OnliDesk Remote"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\{#AppExe}"; Parameters: "--uninstall-service"; Flags: runhidden waituntilterminated; RunOnceId: "UninstallOnliDeskService"
