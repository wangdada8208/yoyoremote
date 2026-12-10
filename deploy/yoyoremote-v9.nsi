; =============================================================================
; YoYoRemote v9 - clean-room NSIS installer (Windows)
;
; Use only STOCK NSIS plugins/helpers (ExecWait sc.exe / netsh / icacls).
; This script deliberately does NOT bundle the legacy unsigned third-party
; service/ACL/shell plugins (SimpleSC.dll, AccessControl.dll,
; ShellExecAsUser.dll): service registration is pure `sc.exe` with delayed
; auto-start + failure recovery, ACLs are `icacls`, and process stops use
; `taskkill`. That keeps the installer free of unsigned-DLL debt.
;
; Build:  makensis deploy\yoyoremote-v9.nsi
; Payload expected next to this script (dist\yoyoremote\...):
;   yoyo-agent.exe, yoyo-tray.exe, yoyo-server.exe, packages\agent,
;   packages\cli, packages\protocol, packages\server, packages\desktop,
;   uninstall helper (optional)
; =============================================================================

Unicode true
SetCompressor /SOLID lzma

; --- Identity (YoYoRemote-owned names; no third-party names) ------------------
!define PRODUCT_NAME "YoYoRemote"
!define PRODUCT_VERSION "9.0.0"
!define PRODUCT_PUBLISHER "YoYoRemote"
!define SERVICE_NAME "YoYoRemoteAgent"
!define SERVICE_DISPLAY "YoYoRemote Agent"
!define FIREWALL_RULE "YoYoRemote Agent"
!define AUMID "com.yoyoremote.tray"
!define REG_KEY "Software\YoYoRemote\Agent"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\YoYoRemote"

Name "${PRODUCT_NAME} ${PRODUCT_VERSION}"
OutFile "YoYoRemote-Setup-${PRODUCT_VERSION}.exe"
InstallDir "$PROGRAMFILES64\YoYoRemote"
InstallDirRegKey HKLM "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel admin
ShowInstDetails show
ShowUninstDetails show

; --- Includes (stock NSIS only: MUI2, LogicLib, FileFunc) ---------------------
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\yoyo-tray.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch YoYoRemote tray"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; --- Helpers (stock plugins only) ---------------------------------------------
; StopSvc: stop the YoYoRemoteAgent service if present (sc.exe, native).
!macro StopSvc
  DetailPrint "Stopping ${SERVICE_NAME} service (sc.exe stop)..."
  ExecWait 'sc.exe stop ${SERVICE_NAME}' $0
  DetailPrint "sc.exe stop ${SERVICE_NAME} exit=$0"
!macroend

; RegisterSvc BINPATH: delayed-auto start + failure recovery via sc.exe.
!macro RegisterSvc BINPATH DISPLAY DESC
  DetailPrint "Registering ${SERVICE_DISPLAY} service (sc.exe create, delayed-auto)..."
  ExecWait 'sc.exe create ${SERVICE_NAME} binPath= "${BINPATH}" start= delayed-auto DisplayName= "${DISPLAY}"' $0
  ${If} $0 != 0
    DetailPrint "sc.exe create failed ($0); trying sc.exe config..."
    ExecWait 'sc.exe config ${SERVICE_NAME} binPath= "${BINPATH}" start= delayed-auto DisplayName= "${DISPLAY}"' $0
  ${EndIf}
  ExecWait 'sc.exe failure ${SERVICE_NAME} reset= 86400 actions= restart/60000/restart/60000/restart/60000' $0
  ExecWait 'sc.exe description ${SERVICE_NAME} "${DESC}"' $0
  DetailPrint "Starting ${SERVICE_NAME} service..."
  ExecWait 'sc.exe start ${SERVICE_NAME}' $0
!macroend

; RemoveSvc: stop + delete the service via sc.exe.
!macro RemoveSvc
  !insertmacro StopSvc
  DetailPrint "Removing ${SERVICE_NAME} service (sc.exe delete)..."
  ExecWait 'sc.exe delete ${SERVICE_NAME}' $0
!macroend

; AddFirewallRule: inbound TCP allow for the agent binary (netsh, native).
!macro AddFirewallRule PROG
  DetailPrint "Adding Windows Defender Firewall rule (netsh)..."
  ExecWait 'netsh advfirewall firewall add rule name="${FIREWALL_RULE}" dir=in action=allow protocol=TCP program="${PROG}" profile=private,domain enable=yes' $0
!macroend

; RemoveFirewallRule: delete the rule by name.
!macro RemoveFirewallRule
  ExecWait 'netsh advfirewall firewall delete rule name="${FIREWALL_RULE}"' $0
!macroend

!macro KillProcesses
  DetailPrint "Stopping running YoYoRemote processes (taskkill)..."
  ExecWait 'taskkill /IM yoyo-agent.exe /F /T' $0
  ExecWait 'taskkill /IM yoyo-tray.exe /F /T' $0
  ExecWait 'taskkill /IM yoyo-server.exe /F /T' $0
!macroend

; --- Install ------------------------------------------------------------------
Section "YoYoRemote Agent (required)" SecAgent
  SectionIn RO
  DetailPrint "Installing ${PRODUCT_NAME} ${PRODUCT_VERSION} to $INSTDIR ..."

  ; Stop old install first (idempotent upgrade: no duplicate services).
  !insertmacro StopSvc
  !insertmacro KillProcesses

  SetOutPath "$INSTDIR"
  File /r "dist\yoyoremote\*.*"

  ; ACLs via OS-native icacls: Users read/execute, Administrators/SYSTEM full.
  DetailPrint "Setting ACLs on $INSTDIR (icacls)..."
  ExecWait 'icacls "$INSTDIR" /grant Users:RX Administrators:F SYSTEM:F /T /Q' $0

  ; Registry: product keys + uninstall info (YoYoRemote-owned).
  WriteRegStr HKLM "${REG_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${REG_KEY}" "Version" "${PRODUCT_VERSION}"
  WriteRegStr HKLM "${REG_KEY}" "ServiceName" "${SERVICE_NAME}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1

  ; Service registration (delayed-auto + failure recovery, pure sc.exe).
  !insertmacro RegisterSvc "$INSTDIR\yoyo-agent.exe" "${SERVICE_DISPLAY}" "${PRODUCT_NAME} v9 agent service (remote desktop endpoint)"

  ; Firewall rule for the agent binary.
  !insertmacro AddFirewallRule "$INSTDIR\yoyo-agent.exe"

  ; Shortcuts: desktop + Start menu. AUMID com.yoyoremote.tray is stamped by
  ; the tray itself on first launch (IPropertyStore); NSIS only creates .lnk.
  CreateDirectory "$SMPROGRAMS\YoYoRemote"
  CreateShortCut "$SMPROGRAMS\YoYoRemote\YoYoRemote.lnk" "$INSTDIR\yoyo-tray.exe" "" "$INSTDIR\yoyo-tray.exe" 0 SW_SHOWNORMAL "" "YoYoRemote remote desktop"
  CreateShortCut "$DESKTOP\YoYoRemote.lnk" "$INSTDIR\yoyo-tray.exe" "" "$INSTDIR\yoyo-tray.exe" 0 SW_SHOWNORMAL "" "YoYoRemote remote desktop"

  ; Uninstaller.
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  DetailPrint "Install complete."
SectionEnd

Section "YoYoRemote Relay Server (optional)" SecServer
  DetailPrint "Registering YoYoRemoteServer service (sc.exe)..."
  ExecWait 'sc.exe create YoYoRemoteServer binPath= "$INSTDIR\yoyo-server.exe" start= delayed-auto DisplayName= "YoYoRemote Server"' $0
  ExecWait 'sc.exe failure YoYoRemoteServer reset= 86400 actions= restart/60000/restart/60000/restart/60000' $0
  ExecWait 'sc.exe description YoYoRemoteServer "${PRODUCT_NAME} v9 relay server service"' $0
  ExecWait 'sc.exe start YoYoRemoteServer' $0
SectionEnd

Section "Start at login (per-user auto-start)" SecAutoStart
  ; HKCU Run key, opt-in section; mirrors the tray --auto-run protocol.
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "YoYoRemoteTray" '"$INSTDIR\yoyo-tray.exe" --auto-run'
SectionEnd

; --- Uninstall (clean: service -> processes -> rules/keys -> files -> self) --
Section "Uninstall" SecUninstall
  DetailPrint "Uninstalling ${PRODUCT_NAME}..."

  ; 1. Service + processes + firewall (native tools only).
  !insertmacro RemoveSvc
  ExecWait 'sc.exe stop YoYoRemoteServer' $0
  ExecWait 'sc.exe delete YoYoRemoteServer' $0
  !insertmacro KillProcesses
  !insertmacro RemoveFirewallRule

  ; 2. Shortcuts, auto-start entry, registry keys.
  Delete "$DESKTOP\YoYoRemote.lnk"
  RMDir /r "$SMPROGRAMS\YoYoRemote"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "YoYoRemoteTray"
  DeleteRegKey HKLM "${REG_KEY}"
  DeleteRegKey HKLM "${UNINST_KEY}"

  ; 3. Files. User data under %ProgramData%\YoYoRemote is KEPT by default;
  ;    pass /P=PURGE to also delete it (documented clean-uninstall parity).
  RMDir /r "$INSTDIR"
  ${GetParameters} $R0
  ${GetOptions} $R0 "/P=" $R1
  ${If} $R1 == "PURGE"
    DetailPrint "Purging user data %ProgramData%\YoYoRemote ..."
    RMDir /r "$PROGRAMFILES64\..\ProgramData\YoYoRemote"
  ${EndIf}

  ; 4. Self-delete last (stock NSIS uninstaller stub handles this).
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DetailPrint "Uninstall complete. User data kept unless /P=PURGE was passed."
SectionEnd
