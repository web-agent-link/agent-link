; AgentLink Native Host — Per-User Windows Installer (Inno Setup)
; Requires NO admin privileges and adds NO background service/startup entry.
; Replace REPLACE_WITH_PROD_EXT_ID and sign binaries before public release.

#define AppName "AgentLink Helper"
#define AppVersion "0.1.0"
#define HostName "dev.agentlink.host"
#define ChromeExtId "dhabblidbcpkkodgmccbhgbfgnclpemd"
#define FirefoxExtId "agentlink@web-agent-link.github.io"

[Setup]
AppId={{8E74A2C1-4B21-4F2B-9B7F-A6E9A3F0D401}
AppName={#AppName}
AppVersion={#AppVersion}
PrivilegesRequired=lowest
DefaultDirName={localappdata}\AgentLink
DefaultGroupName={#AppName}
OutputBaseFilename=AgentLink-Setup-x64
Compression=lzma2
SolidCompression=yes
UninstallDisplayIcon={app}\agentlink-host.exe

[Files]
Source: "agentlink-host.exe"; DestDir: "{app}"; Flags: ignoreversion

[Registry]
Root: HKCU; Subkey: "Software\Google\Chrome\NativeMessagingHosts\{#HostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#HostName}.json"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Microsoft\Edge\NativeMessagingHosts\{#HostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#HostName}.json"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{#HostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#HostName}.json"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Mozilla\NativeMessagingHosts\{#HostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#HostName}.firefox.json"; Flags: uninsdeletekey

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  JsonPath: String;
  ExeEscaped: String;
  ChromeJson: String;
  FirefoxJson: String;
begin
  if CurStep = ssPostInstall then
  begin
    ExeEscaped := ExpandConstant('{app}\agentlink-host.exe');
    StringChangeEx(ExeEscaped, '\', '\\', True);

    ChromeJson :=
      '{' + #13#10 +
      '  "name": "{#HostName}",' + #13#10 +
      '  "description": "AgentLink on-demand local agent bridge",' + #13#10 +
      '  "path": "' + ExeEscaped + '",' + #13#10 +
      '  "type": "stdio",' + #13#10 +
      '  "allowed_origins": ["chrome-extension://{#ChromeExtId}/"]' + #13#10 +
      '}' + #13#10;
    JsonPath := ExpandConstant('{app}\{#HostName}.json');
    SaveStringToFile(JsonPath, ChromeJson, False);

    FirefoxJson :=
      '{' + #13#10 +
      '  "name": "{#HostName}",' + #13#10 +
      '  "description": "AgentLink on-demand local agent bridge",' + #13#10 +
      '  "path": "' + ExeEscaped + '",' + #13#10 +
      '  "type": "stdio",' + #13#10 +
      '  "allowed_extensions": ["{#FirefoxExtId}"]' + #13#10 +
      '}' + #13#10;
    JsonPath := ExpandConstant('{app}\{#HostName}.firefox.json');
    SaveStringToFile(JsonPath, FirefoxJson, False);
  end;
end;

[UninstallDelete]
Type: files; Name: "{app}\{#HostName}.json"
Type: files; Name: "{app}\{#HostName}.firefox.json"
