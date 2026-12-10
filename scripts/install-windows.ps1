<#
.SYNOPSIS
  YoYoRemote v9 - Windows one-click installer (native SCM service + firewall).
.DESCRIPTION
  Installs the YoYoRemote agent as the YoYoRemoteAgent Windows service using
  ONLY OS-native tooling: sc.exe (create/config/failure) or the built-in
  New-Service cmdlet, with delayed auto-start and failure recovery actions,
  plus a Windows Defender Firewall rule. No third-party native helper
  plugins are loaded - service registration is pure sc.exe. The legacy
  unsigned Delphi service plugin (SimpleSC.dll) is never loaded here.

  Run from an elevated PowerShell prompt (the script self-elevates when
  needed). Requires PowerShell 5.1 or later (7+ also supported).

.PARAMETER Uninstall
  Stop and remove the YoYoRemoteAgent service, the firewall rule, shortcuts
  and the Run-key auto-start entry; remove payload files.

.PARAMETER DryRun
  Print every native command (sc.exe / netsh / registry) that would run and
  make no changes. Useful for audits and CI.

.PARAMETER Server
  Install the YoYoRemote relay server service (YoYoRemoteServer) alongside
  the agent. Without it only the agent service is registered.

.PARAMETER AddFirewallRule
  Add the inbound Windows Defender Firewall rule for the agent/server ports
  (default: enabled). Service registration alone does not open the firewall.

.PARAMETER InstallDir
  Payload directory. Default: $env:ProgramFiles\YoYoRemote.

.PARAMETER ServerUrl
  Relay server URL baked into the service command line, e.g. ws://host:8787.

.PARAMETER Purge
  With -Uninstall, also delete user data under %ProgramData%\YoYoRemote
  (default: keep it).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Server -ServerUrl ws://relay:8787
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -DryRun -Server
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [switch]$Uninstall,
  [switch]$DryRun,
  [switch]$Server,
  [switch]$AddFirewallRule = $true,
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'YoYoRemote'),
  [string]$ServerUrl = '',
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'

$AgentServiceName  = 'YoYoRemoteAgent'
$ServerServiceName = 'YoYoRemoteServer'
$AgentDisplayName  = 'YoYoRemote Agent'
$ServerDisplayName = 'YoYoRemote Server'
$FirewallRuleName  = 'YoYoRemote Agent'
$RunKeyPath        = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunValueName      = 'YoYoRemoteTray'
$ProgramDataDir    = Join-Path $env:ProgramData 'YoYoRemote'

function Write-Plan {
  param([Parameter(Mandatory)][string]$Message)
  if ($DryRun) { Write-Host "[dry-run] $Message" } else { Write-Host $Message }
}

# Invoke a native command (sc.exe / netsh / icacls ...). In dry-run mode the
# exact command line is printed and nothing executes.
function Invoke-Native {
  param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string[]]$Arguments
  )
  $display = "$Exe $($Arguments -join ' ')"
  if ($DryRun) {
    Write-Host "[dry-run] $display"
    return
  }
  Write-Host "+ $display"
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed (exit $LASTEXITCODE): $display"
  }
}

function Test-Administrator {
  $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Administrator {
  if ($DryRun) { return }
  if (-not (Test-Administrator)) {
    throw "Administrator rights are required. Re-run from an elevated PowerShell prompt."
  }
}

function Resolve-NodePath {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($null -ne $node) { return $node.Source }
  return (Join-Path $env:ProgramFiles 'nodejs\node.exe')
}

function Get-ServiceBinaryPath {
  param([Parameter(Mandatory)][string]$EntryPoint)
  $node = Resolve-NodePath
  return "`"$node`" `"$EntryPoint`""
}

# Register (or update) a Windows service purely via sc.exe: delayed auto-start
# plus failure recovery actions (restart after 60s, reset counter daily).
function Install-NativeService {
  param(
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][string]$DisplayName,
    [Parameter(Mandatory)][string]$BinaryPath,
    [Parameter(Mandatory)][string]$Description
  )
  $existing = $null
  if (-not $DryRun) {
    $existing = Get-Service -Name $Name -ErrorAction SilentlyContinue
  }
  if ($null -eq $existing) {
    Invoke-Native 'sc.exe' @('create', $Name, 'binPath=', $BinaryPath, 'start=', 'delayed-auto', 'DisplayName=', $DisplayName)
  } else {
    Invoke-Native 'sc.exe' @('config', $Name, 'binPath=', $BinaryPath, 'start=', 'delayed-auto', 'DisplayName=', $DisplayName)
    # Delayed-auto is also expressible as a registry DelayedAutoStart flag;
    # sc.exe "start= delayed-auto" above already sets it. Keep this explicit
    # so the intent survives older sc.exe builds that ignore delayed-auto.
    Invoke-Native 'sc.exe' @('config', $Name, 'start=', 'delayed-auto')
  }
  Invoke-Native 'sc.exe' @('failure', $Name, 'reset=', '86400', 'actions=', 'restart/60000/restart/60000/restart/60000')
  Invoke-Native 'sc.exe' @('description', $Name, $Description)
  Invoke-Native 'sc.exe' @('start', $Name)
}

function Uninstall-NativeService {
  param([Parameter(Mandatory)][string]$Name)
  if ($DryRun) {
    Write-Plan "sc.exe stop $Name"
    Write-Plan "sc.exe delete $Name"
    return
  }
  $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
  if ($null -eq $svc) {
    Write-Host "Service $Name is not installed; nothing to remove."
    return
  }
  Invoke-Native 'sc.exe' @('stop', $Name)
  Invoke-Native 'sc.exe' @('delete', $Name)
}

function Install-FirewallRule {
  param([Parameter(Mandatory)][string]$ProgramPath)
  # Inbound allow for the installed binary on Private+Domain profiles.
  # netsh is OS-native; no third-party firewall helper is used.
  Invoke-Native 'netsh' @('advfirewall', 'firewall', 'add', 'rule', "name=$FirewallRuleName", "dir=in", 'action=allow', 'protocol=TCP', "program=$ProgramPath", 'profile=private,domain', 'enable=yes')
}

function Uninstall-FirewallRule {
  if ($DryRun) {
    Write-Plan "netsh advfirewall firewall delete rule name=`"$FirewallRuleName`""
    return
  }
  & netsh advfirewall firewall delete rule "name=$FirewallRuleName" | Out-Host
}

function Install-ShortcutsAndAutoStart {
  param([Parameter(Mandatory)][string]$TrayExe)
  $desktop = [Environment]::GetFolderPath('Desktop')
  $shortcutPath = Join-Path $desktop 'YoYoRemote.lnk'
  if ($DryRun) {
    Write-Plan "Create shortcut $shortcutPath -> $TrayExe"
    Write-Plan "Set-ItemProperty -Path $RunKeyPath -Name $RunValueName -Value `"`"$TrayExe`" --auto-run`""
    return
  }
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $TrayExe
  $shortcut.WorkingDirectory = $InstallDir
  $shortcut.Description = 'YoYoRemote remote desktop'
  $shortcut.Save()
  Write-Host "Created shortcut $shortcutPath"
  if (-not (Test-Path $RunKeyPath)) {
    New-Item -Path $RunKeyPath -Force | Out-Null
  }
  Set-ItemProperty -Path $RunKeyPath -Name $RunValueName -Value "`"$TrayExe`" --auto-run"
  Write-Host "Registered per-user auto-start (Run key, --auto-run)."
}

function Uninstall-ShortcutsAndAutoStart {
  $desktopLoose = Join-Path ([Environment]::GetFolderPath('Desktop')) 'YoYoRemote.lnk'
  if ($DryRun) {
    Write-Plan "Remove shortcut $desktopLoose"
    Write-Plan "Remove-ItemProperty -Path $RunKeyPath -Name $RunValueName -ErrorAction SilentlyContinue"
    return
  }
  Remove-Item -LiteralPath $desktopLoose -Force -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path $RunKeyPath -Name $RunValueName -ErrorAction SilentlyContinue
  Write-Host "Removed shortcuts and per-user auto-start entry."
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
if ($Uninstall) {
  Write-Host "YoYoRemote v9 Windows uninstall (InstallDir=$InstallDir, Purge=$($Purge.IsPresent), DryRun=$($DryRun.IsPresent))"
  Assert-Administrator
  Uninstall-NativeService -Name $AgentServiceName
  if ($Server) { Uninstall-NativeService -Name $ServerServiceName }
  Uninstall-FirewallRule
  Uninstall-ShortcutsAndAutoStart
  $agentExe = Join-Path $InstallDir 'yoyo-agent.exe'
  $trayExe  = Join-Path $InstallDir 'yoyo-tray.exe'
  if ($DryRun) {
    Write-Plan "Stop-Process yoyo-agent, yoyo-tray (if running)"
    Write-Plan "Remove-Item -Recurse -Force `"$InstallDir`""
    if ($Purge) { Write-Plan "Remove-Item -Recurse -Force `"$ProgramDataDir`"" }
  } else {
    Get-Process -Name 'yoyo-agent', 'yoyo-tray' -ErrorAction SilentlyContinue |
      Stop-Process -Force -ErrorAction SilentlyContinue
    if (Test-Path $InstallDir) {
      Remove-Item -Recurse -Force $InstallDir
      Write-Host "Removed payload $InstallDir"
    }
    if ($Purge -and (Test-Path $ProgramDataDir)) {
      Remove-Item -Recurse -Force $ProgramDataDir
      Write-Host "Purged user data $ProgramDataDir"
    } else {
      Write-Host "Kept user data in $ProgramDataDir (re-run with -Purge to remove it)."
    }
    # Archive leftovers that could not be deleted while a handle was open.
    Remove-Item -ErrorAction SilentlyContinue (Join-Path $InstallDir 'uninstall.exe'), (Join-Path $InstallDir 'uninstall.dat')
  }
  Write-Host 'YoYoRemote uninstall complete.'
  return
}

# ---------------------------------------------------------------------------
# Install
# ---------------------------------------------------------------------------
Assert-Administrator
$nodePath  = Resolve-NodePath
$agentEntry = Join-Path $InstallDir 'packages\agent\src\index.ts'
$serverEntry = Join-Path $InstallDir 'packages\server\src\index.ts'
$agentExe  = Join-Path $InstallDir 'yoyo-agent.exe'
$trayExe   = Join-Path $InstallDir 'yoyo-tray.exe'
$serverExe = Join-Path $InstallDir 'yoyo-server.exe'

Write-Host "YoYoRemote v9 Windows installer (InstallDir=$InstallDir, Server=$($Server.IsPresent), Firewall=$($AddFirewallRule.IsPresent), DryRun=$($DryRun.IsPresent))"
Write-Host "  node: $nodePath"

$agentArgs = ''
if (-not [string]::IsNullOrWhiteSpace($ServerUrl)) {
  $agentArgs = " --server $ServerUrl"
  Write-Host "  relay server: $ServerUrl"
}

# Payload layout (idempotent; re-running upgrades in place).
if ($DryRun) {
  Write-Plan "Copy payload packages\agent,cli,protocol,server,desktop -> $InstallDir"
  Write-Plan "Create launcher wrappers yoyo-agent.exe / yoyo-tray.exe / yoyo-server.exe under $InstallDir"
} else {
  $repoRoot = Split-Path -Parent $PSScriptRoot
  New-Item -ItemType Directory -Force -Path $InstallDir, $ProgramDataDir | Out-Null
  foreach ($pkg in 'agent', 'cli', 'protocol', 'server', 'desktop') {
    $src = Join-Path $repoRoot "packages\$pkg"
    if (Test-Path $src) {
      $dst = Join-Path $InstallDir "packages\$pkg"
      New-Item -ItemType Directory -Force -Path $dst | Out-Null
      Copy-Item -Recurse -Force (Join-Path $src '*') $dst
      Write-Host "Copied packages\$pkg"
    }
  }
  # ACLs via OS-native icacls (replaces any third-party ACL plugin):
  # Users read/execute, Administrators + SYSTEM full control.
  Invoke-Native 'icacls' @($InstallDir, '/grant', 'Users:RX', 'Administrators:F', 'SYSTEM:F', '/T', '/Q')
  # Small .cmd launchers (the .exe names above are the service/shortcut
  # targets; the service binary path points at node + entry directly).
  Set-Content -Path $agentExe -Value "@echo off`r`n`"$nodePath`" `"$agentEntry`" %*`r`n" -Encoding ASCII
  Set-Content -Path $trayExe -Value "@echo off`r`n`"$nodePath`" `"$InstallDir\packages\desktop\src\tray.ts`" %*`r`n" -Encoding ASCII
  Set-Content -Path $serverExe -Value "@echo off`r`n`"$nodePath`" `"$serverEntry`" %*`r`n" -Encoding ASCII
  Write-Host "Wrote launchers under $InstallDir"
}

# Agent service: sc.exe delayed-auto + failure recovery (restart 60s x3 daily reset).
$agentBinPath = Get-ServiceBinaryPath ($agentEntry + $agentArgs)
Install-NativeService -Name $AgentServiceName -DisplayName $AgentDisplayName `
  -BinaryPath $agentBinPath -Description 'YoYoRemote v9 agent service (remote desktop endpoint)'

if ($Server) {
  $serverBinPath = Get-ServiceBinaryPath $serverEntry
  Install-NativeService -Name $ServerServiceName -DisplayName $ServerDisplayName `
    -BinaryPath $serverBinPath -Description 'YoYoRemote v9 relay server service'
}

# Firewall (opt-in via -AddFirewallRule; on by default for the installed binary).
if ($AddFirewallRule) {
  Install-FirewallRule -ProgramPath $agentExe
}

Install-ShortcutsAndAutoStart -TrayExe $trayExe

Write-Host 'Done. Verify with: Get-Service YoYoRemoteAgent'
Write-Host 'Logs: Windows Event Viewer > Windows Logs > System (service), %ProgramData%\YoYoRemote\logs'
if ($DryRun) { Write-Host '[dry-run] no changes were made.' }
