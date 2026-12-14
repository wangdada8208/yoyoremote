<#
.SYNOPSIS
  YoYoRemote v13 - optional Windows virtual-driver installer wrapper.

.DESCRIPTION
  Thin PowerShell wrapper around packages/agent/src/v13-driver-manager.ts.
  It NEVER bundles third-party driver binaries: the manager downloads from
  the upstream project's official release URL only after the exact URL and
  SHA-256 are pinned, verifies the hash and the Authenticode signature
  (Get-AuthenticodeSignature), and requires explicit consent + elevation.

  Default behaviour is a DRY RUN: the plan (steps, warnings, degraded-mode
  fallbacks) is printed and nothing is downloaded or installed. Pass -Apply
  together with a typed consent confirmation to actually install. The
  script self-elevates (UAC) only when -Apply is given.

.PARAMETER Component
  win-virtual-display | win-virtual-gamepad | all (default: win-virtual-display)

.PARAMETER Apply
  Actually perform the install/uninstall. Without it, only the plan runs.

.PARAMETER Uninstall
  Plan (or with -Apply, perform) removal instead of installation.

.PARAMETER Status
  Print presence status for the component(s) and exit.

.PARAMETER Url
  Exact official upstream artifact URL (required for -Apply downloads).
  Must be https on an allowlisted host for the component.

.PARAMETER Sha256
  Pinned SHA-256 (64 hex) of the artifact (required for -Apply downloads).
  We intentionally ship no pre-pinned hashes for other people's binaries:
  pin the hash of the release asset you reviewed.

.PARAMETER AcknowledgeEol
  Required with -Apply for win-virtual-gamepad: ViGEmBus is archived/EOL
  (final signed build 1.22.0, retired 2023-11-02, unmaintained).

.PARAMETER RepoRoot
  Path to the YoYoRemote checkout (defaults to the script's parent folder).

.EXAMPLE
  powershell -File scripts\install-drivers-win.ps1 -Component win-virtual-display
  # Dry-run plan only. Nothing changes.

.EXAMPLE
  powershell -File scripts\install-drivers-win.ps1 -Component win-virtual-gamepad `
    -Url <exact-official-1.22.0-release-asset-url> `
    -Sha256 <pinned-64-hex> -Apply -AcknowledgeEol
  # Prompts for consent, self-elevates, verifies hash + signature, installs.

.NOTES
  Requires Node >= 22.6 (to run the TypeScript manager directly) on PATH as
  `node`. PowerShell 5.1 or later.
#>
[CmdletBinding()]
param(
  [ValidateSet("win-virtual-display", "win-virtual-gamepad", "all")]
  [string]$Component = "win-virtual-display",
  [switch]$Apply,
  [switch]$Uninstall,
  [switch]$Status,
  [string]$Url,
  [string]$Sha256,
  [switch]$AcknowledgeEol,
  [string]$RepoRoot
)

$ErrorActionPreference = "Stop"

if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent $PSScriptRoot
}
$Manager = Join-Path $RepoRoot "packages\agent\src\v13-driver-manager.ts"
if (-not (Test-Path -LiteralPath $Manager)) {
  Write-Error "Driver manager not found at $Manager (pass -RepoRoot to the YoYoRemote checkout)."
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "node (Windows build >= 22.6) was not found on PATH. Install Node.js first; this script runs the TypeScript driver manager directly."
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Self-elevate only for a real apply; dry-runs/status never prompt for UAC.
if ($Apply -and -not $Status -and -not (Test-IsAdmin)) {
  Write-Host "Elevating: driver install/remove needs Administrator rights (UAC prompt follows)."
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $PSCommandPath,
              "-Component", $Component, "-Apply")
  if ($Uninstall) { $argList += "-Uninstall" }
  if ($Url) { $argList += @("-Url", $Url) }
  if ($Sha256) { $argList += @("-Sha256", $Sha256) }
  if ($AcknowledgeEol) { $argList += "-AcknowledgeEol" }
  $argList += @("-RepoRoot", $RepoRoot)
  $proc = Start-Process -FilePath "powershell.exe" -ArgumentList $argList -Verb RunAs -Wait -PassThru
  exit $proc.ExitCode
}

function Invoke-Manager {
  param([string[]]$ManagerArgs)
  $nodeArgs = @($Manager) + $ManagerArgs
  Write-Host ">> node $($nodeArgs -join ' ')"
  & node @nodeArgs
  return $LASTEXITCODE
}

$components = @()
if ($Component -eq "all") { $components = @("win-virtual-display", "win-virtual-gamepad") }
else { $components = @($Component) }

$exitCode = 0
foreach ($comp in $components) {
  if ($Status) {
    $code = Invoke-Manager @("status", $comp)
    if ($code -ne 0) { $exitCode = $code }
    continue
  }

  if (-not $Apply) {
    Write-Host ""
    Write-Host "=== DRY RUN (default): plan for $comp - nothing will be downloaded or installed ==="
    Write-Host "Re-run with -Apply (plus -Url/-Sha256 pin and typed consent) to install."
    $code = Invoke-Manager @("install", $comp, "--dry-run")
    if ($code -ne 0) { $exitCode = $code }
    continue
  }

  # -Apply path: hard gates before the manager runs anything.
  if (-not $Url -or -not $Sha256) {
    Write-Error "Refusing to apply: -Url and -Sha256 (the pinned official release asset and its hash) are required. YoYoRemote does not ship pre-pinned third-party binaries."
  }
  if ($Sha256 -notmatch '^[0-9a-fA-F]{64}$') {
    Write-Error "Refusing to apply: -Sha256 must be 64 hex characters."
  }
  if ($comp -eq "win-virtual-gamepad" -and -not $AcknowledgeEol) {
    Write-Error "Refusing to apply: ViGEmBus is EOL/unmaintained (final 1.22.0). Pass -AcknowledgeEol to confirm you accept that."
  }

  Write-Host ""
  Write-Host "=== APPLY: $comp ==="
  Write-Host "This will download $Url, verify SHA-256 $Sha256 and the Authenticode signature,"
  Write-Host "then install a third-party kernel driver. Type YES to consent:"
  $answer = Read-Host "Consent (type YES)"
  if ($answer -ne "YES") {
    Write-Host "Aborted: consent not given. Nothing was installed."
    $exitCode = 1
    continue
  }

  $managerArgs = @()
  if ($Uninstall) {
    $managerArgs = @("uninstall", $comp, "--apply", "--consent")
  } else {
    $managerArgs = @("install", $comp, "--apply", "--consent", "--url", $Url, "--sha256", $Sha256)
    if ($AcknowledgeEol) { $managerArgs += "--acknowledge-eol" }
  }
  $code = Invoke-Manager $managerArgs
  if ($code -ne 0) {
    $exitCode = $code
    Write-Host "Manager reported failure for $comp (exit $code). Check the plan output above; signature/hash failures refuse installation by design."
  }
}

exit $exitCode
