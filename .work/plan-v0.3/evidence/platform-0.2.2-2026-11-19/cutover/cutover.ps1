<#
.SYNOPSIS
  E2-PREP v3 DRAFT (campaign 29, task-35) -- parameterized cutover / rollback for
  MyWork on DSH 0.2.2-rc.5. NOT ACCEPTED, NOT STAGING-TESTED, NOT FOR LIVE USE.

.DESCRIPTION
  v3 keeps the v2 procedure and implements the Lead decisions OQ-11..OQ-17
  (recorded in README.md and cutover-validation.schema.md):
    OQ-11 launcher CLI = `source` form (pinned node --import tsx/esm
          apps/cli/src/bin.ts), the form proven by P-09 and used by staging;
          `built` (apps/cli/lib/bin.js) is a documented fallback only and needs
          -AllowBuiltCliFallback (staging experiments). The mode is recorded in
          the registry.
    OQ-12 the real live entry point `cmd /k pnpm --dir <old-checkout> dsh web`
          and all owner shortcuts/desktop files are ACCEPTED RESIDUALS: they are
          inventoried (reports/entrypoints.json), never modified, and the switch
          refuses without -AcceptResidualEntryPoints. New start = the updated
          .dsh\bin\dsh.cmd / start-target.cmd wrapper; exact commands in README.
    OQ-13 validation marker `cutover-validation.json` is versioned
          (schemaVersion=1) and must carry: stagedProfilePath, profile manifest
          hashes (package.json/cordis.yml/cordis.patch.yml/pnpm-lock.yaml),
          mywork-pack tarball SHA256s, boot-stderr log SHA256, no-skipped-
          bundles proof, P-19 acceptance id/verdict, P-21 drill evidence id,
          timestamp, HEAD SHA. Missing/invalid marker => refuse before any stop.
          (-AllowIncompleteP21Drill exists ONLY for the P-21 staging drill,
          which runs before the final marker can cite itself.)
    OQ-14 quarantine+backup are kept until P-24 acceptance + at least 7 days,
          never auto-deleted; ACL note and measured size (~650 MB dry-run) are
          in the registry and README; disk headroom is checked before Switch.
    OQ-15 detached worker = Start-Process pwsh -WindowStyle Hidden -PassThru +
          PID/log file; S1 staging drill must prove survival after GUI death;
          -Phase Recover handles the worker-died case.
    OQ-16 P-21 drill must exercise BOTH automatic rollback and explicit
          -Phase Recover, each with hash equality and a working old state.
    OQ-17 state dirs (sessions/storages/dsh-mywork/task-board/settings-like
          files) are never replaced by the profile swap, are covered by the
          backup, and Verify fails if any file disappears; no data deletion.

  Phases
    Prepare   backup + registry(pre-switch) + entry-point inventory + staged
              profile validation + disk-headroom + downtime-window plan.
    Switch    one command: spawns a detached worker (L-04). Worker: validate
              staged profile -> disk headroom -> registry before switch ->
              identity stop -> profile quarantine + install -> launcher swap ->
              start target -> verify (retries) -> on failure auto-Rollback.
    Verify    read-only checks with retries; writes verify-report.json.
    Rollback  one command: spawns a detached worker. Worker: identity stop ->
              move target profile aside -> restore quarantined old profile ->
              restore launcher -> start old -> verify old baseline.
    Recover   last-resort recovery after a FAILED auto-rollback or a died
              worker (detects which swap steps actually happened).
    Status    read-only facts.

  -DryRun performs every step against a throwaway copy inside
  .tmp/cutover-draft/dryrun-v3-* and never writes live files, stops processes or
  starts servers. Live interactions allowed in the draft are read-only:
  Get-NetTCPConnection, WMI process reads, file reads, shortcut resolution, and
  one `start-target.cmd --version` under an isolated scratch DSH_HOME.

.EXAMPLE
  pwsh -NoProfile -File .\cutover.ps1 -Phase Status
  pwsh -NoProfile -File .\cutover.ps1 -Phase Prepare -OwnerApproved
  pwsh -NoProfile -File .\cutover.ps1 -Phase Switch -OwnerApproved -AcceptResidualEntryPoints
  pwsh -NoProfile -File .\cutover.ps1 -Phase Rollback -OwnerApproved
  pwsh -NoProfile -File .\cutover.ps1 -Phase Prepare -DryRun -StagedProfile .\fake-staged-profile
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Prepare', 'Switch', 'Verify', 'Rollback', 'Recover', 'Status')]
  [string]$Phase,

  [string]$LiveHome = 'C:\Users\Dmitry\.dsh',
  [string]$TargetCheckout = 'C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5',
  [string]$PinnedNode = 'C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe',
  [string]$PinnedNodeVersion = '24.22.1',
  [string]$TargetCommit = '9c2670d3bce5275e0d1610272958121af87787bb',
  [int]$Port = 3080,
  [string]$ProbeHost = '127.0.0.1',
  [string]$BackupRoot = 'C:\DSH-Backups\cutover-20261119-rc5',
  [string]$StagedProfile = 'C:\DSH-Backups\migration-20261119-rc5\home\profiles\web',
  [string]$ValidationMarker = 'cutover-validation.json',
  [string]$CutoverDir = '',
  [string]$EvidenceDir = '',
  [string[]]$LaunchArgs = @('web'),
  [ValidateSet('source', 'built')]
  [string]$CliEntryMode = 'source',
  [switch]$OwnerApproved,
  [switch]$DryRun,
  [switch]$Detached,
  [switch]$ProbeHttp,
  [switch]$SkipStateBackup,
  [switch]$SkipProfileSwap,
  [switch]$AcceptResidualEntryPoints,
  [switch]$WaitForWorker,
  [switch]$NoOpen,
  [switch]$DryRunFullCopy,
  [switch]$AllowBuiltCliFallback,
  [switch]$AllowIncompleteP21Drill,
  [int]$FreeSpaceOverrideMB = -1,
  [int]$MinFreeSpaceMarginMB = 1024,
  [int]$PortTimeoutSec = 120,
  [int]$StopTimeoutSec = 60,
  [int]$VerifyAttempts = 12,
  [int]$VerifyIntervalSec = 5,
  [int]$WorkerWaitSec = 900
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# D-4 (found by the P-21 drill): '--no-open' cannot be smuggled through
# -LaunchArgs on the pwsh -File command line (it looks like a parameter), so a
# dedicated switch appends it. Staging drill uses -NoOpen.
if ($NoOpen -and -not ($LaunchArgs -contains '--no-open')) { $LaunchArgs = @($LaunchArgs) + '--no-open' }

# ===========================================================================
# Section 1. Logging / generic helpers
# ===========================================================================

$script:LogPath = $null
$script:DryRunRoot = $null
$script:CutoverDirForRegistry = $null
$script:NowStamp = { (Get-Date -Format 'yyyyMMdd-HHmmss') }

# OQ-13: the validation marker is versioned. Refuse any other schema version
# (a marker from an older protocol must not silently pass a newer switch).
$script:MarkerSchemaVersion = 1
$script:MarkerSchemaVersionsSupported = @(1)

# OQ-14/OQ-20: retention/ACL policy recorded in every registry (human-executed rule).
$script:RetentionPolicy = [ordered]@{
  quarantineAndBackup = 'keep until P-24 acceptance AND at least 7 days; never auto-deleted'
  retentionEnd = 'P-24 acceptance + >= 7 days; deletion only by a separate owner decision (OQ-20)'
  measuredStateBackupMB = '~650 MB (dry-run measurement 2026-11-20; real value written per run)'
  acl = 'cutover/quarantine dirs inherit the owner-only ACL from C:\DSH-Backups (OQ-20); no credentials are copied'
  deletion = 'manual owner decision only, after P-24 + 7 days and only when rollback is no longer needed'
}

# OQ-18/OQ-19/OQ-21: ownership and freeze rules for the cutover artifacts.
$script:CutoverPolicy = [ordered]@{
  markerSchema = 'cutover-validation.json schemaVersion=1 is FROZEN until M3 (OQ-18); a key rename requires changing the consumer + cutover-validation.schema.md and notifying the Lead'
  p21DrillMarker = 'P-21 drill runs with -AllowIncompleteP21Drill; the final marker is re-emitted with the drill id/verdict before P-22/M3 (OQ-21)'
  cutoverFlag = 'the registry cutover:true flag is set by the P-23 worker ONLY after a successful Verify; the Lead owns the P-23 decision (OQ-19)'
  immutableEvidenceCopy = '.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/ (post-switch registry + worker log + hash manifest; staging registry stays the source) (OQ-19)'
}

# OQ-17: data dirs that must never be replaced by the profile swap and are
# covered by the state backup (settings-like files are covered separately in
# $script:CriticalFiles).
$script:StateDirs = @('sessions', 'storages', 'dsh-mywork', 'task-board')

function Write-Step {
  param([Parameter(Mandatory = $true)][string]$Message)
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  if ($script:DryRunRoot) { Write-Host ('[DRY-RUN] ' + $line) } else { Write-Host $line }
  if ($script:LogPath) { Add-Content -LiteralPath $script:LogPath -Value $line -Encoding utf8 }
}

function Write-Json {
  param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][object]$Value)
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  $Value | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $Path -Encoding utf8
}

function Read-Json {
  param([Parameter(Mandatory = $true)][string]$Path)
  return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}

function Get-Sha256 {
  param([Parameter(Mandatory = $true)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-OwnerApproval {
  param([Parameter(Mandatory = $true)][string]$Action)
  if ($DryRun) { return }
  if (-not $OwnerApproved) {
    throw "refusing to $Action without -OwnerApproved (P-22 freeze + explicit owner permission are preconditions)."
  }
}

function Initialize-Log {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][string]$Name)
  $script:LogPath = Join-Path $Dir ('logs\' + $Name + '.log')
  Set-Content -LiteralPath $script:LogPath -Value ('# cutover v2 log ' + (Get-Date -Format o)) -Encoding utf8
}

function New-CutoverWorkDir {
  param([Parameter(Mandatory = $true)][string]$Prefix)
  $stamp = & $script:NowStamp
  if ($DryRun) {
    $root = Join-Path $PSScriptRoot ('dryrun-v3-' + $stamp)
    foreach ($sub in @('backup', 'logs', 'reports', 'plans', 'quarantine')) { New-Item -ItemType Directory -Path (Join-Path $root $sub) -Force | Out-Null }
    $script:DryRunRoot = $root
    return $root
  }
  $dir = Join-Path $BackupRoot ($Prefix + '-' + $stamp)
  foreach ($sub in @('backup', 'logs', 'reports', 'plans', 'quarantine')) { New-Item -ItemType Directory -Path (Join-Path $dir $sub) -Force | Out-Null }
  return $dir
}

function Get-DirectoryStats {
  param([Parameter(Mandatory = $true)][string]$Root)
  $files = @(Get-ChildItem -LiteralPath $Root -Recurse -File -ErrorAction SilentlyContinue)
  $bytes = ($files | Measure-Object Length -Sum).Sum
  return [ordered]@{ root = $Root; files = $files.Count; bytes = [long]($bytes ?? 0) }
}

function Resolve-ExistingPath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $Path }
  if (Test-Path -LiteralPath $Path) { return (Resolve-Path -LiteralPath $Path).Path }
  return $Path
}

# Normalize caller-provided paths once so staging/relative arguments cannot make
# later Split-Path / Join-Path calls operate on empty strings (v2 draft).
$LiveHome = Resolve-ExistingPath $LiveHome
$TargetCheckout = Resolve-ExistingPath $TargetCheckout
$PinnedNode = Resolve-ExistingPath $PinnedNode
$StagedProfile = Resolve-ExistingPath $StagedProfile

# OQ-14: disk headroom check. The state backup is the largest write; the
# quarantine rename on the same volume needs no extra copy space (robocopy
# fallback does). Both volumes are measured and the required minimum is
# state-backup bytes + a safety margin.
function Get-FreeSpaceMB {
  param([Parameter(Mandatory = $true)][string]$Path)
  if ($FreeSpaceOverrideMB -ge 0) { return [long]$FreeSpaceOverrideMB }
  $full = [System.IO.Path]::GetFullPath($Path)
  $root = [System.IO.Path]::GetPathRoot($full)
  try {
    $drive = New-Object System.IO.DriveInfo $root
    return [long][math]::Floor($drive.AvailableFreeSpace / 1MB)
  } catch {
    return -1
  }
}

function Get-DiskHeadroom {
  param([Parameter(Mandatory = $true)][long]$StateBytes)
  $requiredMB = [long][math]::Ceiling($StateBytes / 1MB) + [long]$MinFreeSpaceMarginMB
  $liveFreeMB = Get-FreeSpaceMB -Path $LiveHome
  $backupFreeMB = Get-FreeSpaceMB -Path (Split-Path -Parent $BackupRoot)
  $backupVolumeSameAsLive = $false
  try {
    $liveRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($LiveHome))
    $backupRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($BackupRoot))
    $backupVolumeSameAsLive = ($liveRoot -ieq $backupRoot)
  } catch { $backupVolumeSameAsLive = $false }
  return [ordered]@{
    stateBackupMB = [long][math]::Ceiling($StateBytes / 1MB)
    safetyMarginMB = [long]$MinFreeSpaceMarginMB
    requiredFreeMB = $requiredMB
    liveVolumeFreeMB = $liveFreeMB
    backupVolumeFreeMB = $backupFreeMB
    sameVolume = $backupVolumeSameAsLive
    liveOverride = ($FreeSpaceOverrideMB -ge 0)
    verdict = if ($liveFreeMB -ge 0 -and $backupFreeMB -ge 0 -and $liveFreeMB -ge $requiredMB -and $backupFreeMB -ge $requiredMB) { 'PASS' } else { 'FAIL' }
  }
}

function Assert-DiskHeadroom {
  param([Parameter(Mandatory = $true)][long]$StateBytes, [switch]$AlwaysThrow)
  $headroom = Get-DiskHeadroom -StateBytes $StateBytes
  Write-Step ("headroom: required $($headroom.requiredFreeMB) MB; live volume $($headroom.liveVolumeFreeMB) MB free; backup volume $($headroom.backupVolumeFreeMB) MB free; sameVolume=$($headroom.sameVolume); verdict=$($headroom.verdict)")
  if ($AlwaysThrow -and $headroom.verdict -ne 'PASS') {
    throw ("insufficient disk headroom for the cutover: required $($headroom.requiredFreeMB) MB, live free $($headroom.liveVolumeFreeMB) MB, backup free $($headroom.backupVolumeFreeMB) MB (OQ-14)")
  }
  return $headroom
}

function Get-StateBackupBytes {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $summaryPath = Join-Path $Dir 'reports\state-backup-summary.json'
  if (Test-Path -LiteralPath $summaryPath) {
    $summary = Read-Json $summaryPath
    $total = [long]0
    foreach ($entry in @($summary)) {
      if ($null -ne $entry -and $entry.PSObject.Properties.Name -contains 'bytes' -and $null -ne $entry.bytes) { $total += [long]$entry.bytes }
    }
    if ($total -gt 0) { return $total }
  }
  # Fallback: measure the live state dirs (read-only).
  $total = [long]0
  foreach ($name in $script:StateDirs) {
    $path = Join-Path $LiveHome $name
    if (Test-Path -LiteralPath $path) {
      $stats = Get-DirectoryStats $path
      $total += [long]$stats.bytes
    }
  }
  return $total
}

# ===========================================================================
# Section 2. Preconditions (fail closed)
# ===========================================================================

function Assert-PinnedNode {
  Write-Step ('preconditions: pinned Node ' + $PinnedNode)
  if (-not (Test-Path -LiteralPath $PinnedNode -PathType Leaf)) { throw "pinned Node not found: $PinnedNode" }
  $version = (& $PinnedNode --version).Trim()
  if ($version -ne ('v' + $PinnedNodeVersion)) { throw "pinned Node reports $version, expected v$PinnedNodeVersion (D-06/L-03)" }
  Write-Step ('preconditions: node ' + $version + ' ok')
}

function Assert-TargetPrepared {
  if (-not (Test-Path -LiteralPath $TargetCheckout -PathType Container)) { throw "target checkout not found: $TargetCheckout" }
  $head = (& git -C $TargetCheckout rev-parse HEAD 2>$null).Trim()
  if ($head -ne $TargetCommit) { throw "target checkout HEAD is $head, expected $TargetCommit (exact 0.2.2-rc.5 tag commit)" }
  foreach ($relative in @('package.json', 'node_modules\.modules.yaml', 'pnpm-lock.yaml')) {
    if (-not (Test-Path -LiteralPath (Join-Path $TargetCheckout $relative))) { throw "target checkout is not prepared: missing $relative (P-09)" }
  }
  $version = (Read-Json (Join-Path $TargetCheckout 'package.json')).version
  if ($version -ne '0.2.2-rc.5') { throw "target checkout version is $version, expected 0.2.2-rc.5" }
  # OQ-11: the accepted launcher form is `source` (pinned node + tsx +
  # apps/cli/src/bin.ts); `built` is a documented fallback for staging
  # experiments only and must be requested explicitly.
  if ($CliEntryMode -eq 'built' -and -not $AllowBuiltCliFallback) {
    throw '-CliEntryMode built is a documented fallback only (OQ-11: source form is the accepted launcher); pass -AllowBuiltCliFallback for a staging experiment'
  }
  Write-Step ('preconditions: launcher CLI mode = ' + $CliEntryMode + $(if ($AllowBuiltCliFallback) { ' (fallback explicitly allowed)' } else { ' (OQ-11 accepted form)' }))
  if ($CliEntryMode -eq 'source') {
    foreach ($relative in @('apps\cli\src\bin.ts', 'node_modules\tsx')) {
      if (-not (Test-Path -LiteralPath (Join-Path $TargetCheckout $relative))) { throw "target source CLI is not runnable: missing $relative (use -CliEntryMode built to override)" }
    }
  } else {
    if (-not (Test-Path -LiteralPath (Join-Path $TargetCheckout 'apps\cli\lib\bin.js'))) { throw 'target built CLI missing: apps\cli\lib\bin.js' }
  }
  Write-Step ('preconditions: target ' + $head.Substring(0, 10) + ' ok, cliEntryMode=' + $CliEntryMode)
}

function Assert-LiveHome {
  if (-not (Test-Path -LiteralPath $LiveHome -PathType Container)) { throw "live DSH home not found: $LiveHome" }
  foreach ($relative in @('bin\dsh.cmd', 'profiles\web\package.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $LiveHome $relative))) { throw "live home is not the expected DSH layout: missing $relative" }
  }
  Write-Step 'preconditions: live home layout ok'
}

# ===========================================================================
# Section 3. Staged profile validation (OQ-1 gate; refuse without a marker)
# ===========================================================================

function Get-StagedProfileValidation {
  <#
    OQ-13: versioned validation marker gate.
    Required marker fields (schemaVersion=1):
      schemaVersion, stagedProfilePath, profileManifestHashes
      (package.json/cordis.yml/cordis.patch.yml/pnpm-lock.yaml),
      myworkPackTarballs [{path,sha256}], bootStderrLog {path,sha256},
      noSkippedBundles {proof, skippedBundles[], myworkControllerActive,
      myworkWebActive}, p19Acceptance {id,verdict}, p21DrillEvidence {id},
      timestamp, headSha.
    Missing/invalid marker => refuse BEFORE any process is stopped.
    -AllowIncompleteP21Drill exists ONLY for the P-21 staging drill (which runs
    before the final marker can cite its own drill id); final M3 refuses.
  #>
  param([Parameter(Mandatory = $true)][string]$Profile)
  $result = [ordered]@{
    profile = $Profile
    exists = (Test-Path -LiteralPath $Profile -PathType Container)
    markerPath = (Join-Path $Profile $ValidationMarker)
    markerExists = $false
    ready = $false
    schemaVersion = $null
    errors = @()
    missingMarkerFields = @()
    hashes = [ordered]@{}
    marker = $null
    repointedTo02 = $false
    p19Acceptance = $null
    p21DrillEvidenceId = $null
    myworkPackTarballs = @()
    bootStderrLog = $null
    noSkippedBundles = $null
  }
  if (-not $result.exists) { $result.errors += "staged profile not found: $Profile"; return $result }
  if (-not (Test-Path -LiteralPath $result.markerPath -PathType Leaf)) {
    $result.errors += "validation marker missing: $($result.markerPath) (P-17/P-19 must produce it; refusing)"
    return $result
  }
  $result.markerExists = $true
  try { $marker = Read-Json $result.markerPath } catch { $result.errors += "validation marker is not valid JSON: $($_.Exception.Message)"; return $result }
  $result.marker = $marker
  $requiredFields = @(
    'schemaVersion', 'stagedProfilePath', 'profileManifestHashes', 'myworkPackTarballs',
    'bootStderrLog', 'noSkippedBundles', 'p19Acceptance', 'p21DrillEvidence', 'timestamp', 'headSha'
  )
  foreach ($field in $requiredFields) {
    if ($marker.PSObject.Properties.Name -notcontains $field) { $result.missingMarkerFields += $field }
  }
  if ($result.missingMarkerFields.Count -gt 0) {
    $result.errors += "validation marker misses required field(s) (schema v$($script:MarkerSchemaVersion)): $($result.missingMarkerFields -join ', ')"
    return $result
  }
  # --- schema version (OQ-13: versioned, never silently accept another) ---
  $schemaVersion = $null
  try { $schemaVersion = [int]$marker.schemaVersion } catch { $schemaVersion = $null }
  $result.schemaVersion = $schemaVersion
  if ($null -eq $schemaVersion -or -not ($script:MarkerSchemaVersionsSupported -contains $schemaVersion)) {
    $result.errors += ("unsupported validation-marker schemaVersion " + [string]$marker.schemaVersion + "; supported: " + ($script:MarkerSchemaVersionsSupported -join ', '))
    return $result
  }
  # --- staged profile path must be the profile being validated ---
  $markerProfile = ([string]$marker.stagedProfilePath).TrimEnd('\', '/')
  $actualProfile = $Profile.TrimEnd('\', '/')
  if ($markerProfile -ine $actualProfile) {
    $result.errors += "validation marker stagedProfilePath is '$markerProfile', expected '$actualProfile'"
  }
  # --- HEAD SHA ---
  if ([string]$marker.headSha -ne $TargetCommit) {
    $result.errors += "validation marker headSha is '$($marker.headSha)', expected $TargetCommit"
  }
  # --- profile manifest hashes: package.json, cordis.yml, cordis.patch.yml, lock ---
  $manifestHashMap = $marker.profileManifestHashes
  foreach ($relative in @('package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-lock.yaml')) {
    $actual = Get-Sha256 (Join-Path $Profile $relative)
    $expected = $null
    if ($null -ne $manifestHashMap -and $manifestHashMap.PSObject.Properties.Name -contains $relative) { $expected = [string]$manifestHashMap.$relative }
    $result.hashes[$relative] = [ordered]@{ expected = $expected; actual = $actual }
    if ($expected -eq $null) { $result.errors += "marker has no profile manifest hash for $relative" }
    elseif ($actual -eq $null) { $result.errors += "staged profile misses $relative" }
    elseif ($actual -ne $expected.ToLowerInvariant()) { $result.errors += "profile hash mismatch for ${relative}: marker=$expected actual=$actual" }
  }
  # --- mywork-pack tarball SHA256s ---
  $tarballs = @($marker.myworkPackTarballs)
  if ($tarballs.Count -eq 0) { $result.errors += 'marker lists no myworkPackTarballs (both 0.2.0 tarballs are required by OQ-13)' }
  foreach ($entry in $tarballs) {
    $path = if ($null -ne $entry -and $entry.PSObject.Properties.Name -contains 'path') { [string]$entry.path } else { '' }
    $expected = if ($null -ne $entry -and $entry.PSObject.Properties.Name -contains 'sha256') { [string]$entry.sha256 } else { '' }
    $actual = if ($path -ne '') { Get-Sha256 $path } else { $null }
    $result.myworkPackTarballs += [ordered]@{ path = $path; expected = $expected; actual = $actual }
    if ($path -eq '' -or $expected -eq '') { $result.errors += 'myworkPackTarballs entry misses path/sha256' }
    elseif ($actual -eq $null) { $result.errors += "mywork-pack tarball not found: $path" }
    elseif ($actual -ne $expected.ToLowerInvariant()) { $result.errors += "mywork-pack tarball hash mismatch: $path" }
  }
  # --- boot stderr log hash (no-skipped-bundles evidence source) ---
  $bootLog = $marker.bootStderrLog
  if ($null -eq $bootLog -or $bootLog.PSObject.Properties.Name -notcontains 'path' -or $bootLog.PSObject.Properties.Name -notcontains 'sha256') {
    $result.errors += 'marker bootStderrLog must carry path+sha256'
  } else {
    $bootPath = [string]$bootLog.path
    $bootExpected = [string]$bootLog.sha256
    $bootActual = Get-Sha256 $bootPath
    $result.bootStderrLog = [ordered]@{ path = $bootPath; expected = $bootExpected; actual = $bootActual }
    if ($bootActual -eq $null) { $result.errors += "boot stderr log not found: $bootPath" }
    elseif ($bootActual -ne $bootExpected.ToLowerInvariant()) { $result.errors += "boot stderr log hash mismatch: $bootPath" }
  }
  # --- no-skipped-bundles proof ---
  $proof = $marker.noSkippedBundles
  if ($null -eq $proof) { $result.errors += 'marker noSkippedBundles proof missing' }
  else {
    $skipped = @()
    if ($proof.PSObject.Properties.Name -contains 'skippedBundles') { $skipped = @($proof.skippedBundles) }
    $result.noSkippedBundles = [ordered]@{
      proof = if ($proof.PSObject.Properties.Name -contains 'proof') { [string]$proof.proof } else { $null }
      skippedBundles = $skipped
      myworkControllerActive = if ($proof.PSObject.Properties.Name -contains 'myworkControllerActive') { [bool]$proof.myworkControllerActive } else { $false }
      myworkWebActive = if ($proof.PSObject.Properties.Name -contains 'myworkWebActive') { [bool]$proof.myworkWebActive } else { $false }
    }
    if ($skipped.Count -gt 0) { $result.errors += ('marker proves skipped bundles: ' + ($skipped -join ', ')) }
    if (-not $result.noSkippedBundles.myworkControllerActive) { $result.errors += 'marker noSkippedBundles.myworkControllerActive is not true' }
    if (-not $result.noSkippedBundles.myworkWebActive) { $result.errors += 'marker noSkippedBundles.myworkWebActive is not true' }
  }
  # --- P-19 acceptance id/verdict ---
  $p19 = $marker.p19Acceptance
  if ($null -eq $p19 -or $p19.PSObject.Properties.Name -notcontains 'id' -or $p19.PSObject.Properties.Name -notcontains 'verdict') {
    $result.errors += 'marker p19Acceptance must carry id+verdict'
  } else {
    $result.p19Acceptance = [ordered]@{ id = [string]$p19.id; verdict = [string]$p19.verdict }
    if ([string]::IsNullOrWhiteSpace([string]$p19.id)) { $result.errors += 'marker p19Acceptance.id is empty' }
    if (@('PASS', 'PASS-WITH-FINDINGS', 'PASS WITH FINDINGS') -notcontains ([string]$p19.verdict)) {
      $result.errors += "marker p19Acceptance.verdict '$($p19.verdict)' is not an accepted P-19 verdict"
    }
  }
  # --- P-21 drill evidence id (final M3 requires it; staging drill exempt) ---
  $p21 = $marker.p21DrillEvidence
  $p21Id = if ($null -ne $p21 -and $p21.PSObject.Properties.Name -contains 'id') { [string]$p21.id } else { '' }
  if ([string]::IsNullOrWhiteSpace($p21Id)) {
    if ($AllowIncompleteP21Drill) {
      Write-Step 'WARNING: marker has no P-21 drill evidence id; allowed ONLY by -AllowIncompleteP21Drill (P-21 staging drill run). The final M3 switch will refuse this marker.'
    } else {
      $result.errors += 'marker p21DrillEvidence.id missing: the final M3 switch requires the P-21 drill evidence id (OQ-13); use -AllowIncompleteP21Drill ONLY for the P-21 drill itself'
    }
  } else {
    $result.p21DrillEvidenceId = $p21Id
  }
  # --- timestamp (ConvertFrom-Json may already have turned an ISO string into
  # a [datetime]; accept that, otherwise parse with the invariant culture) ---
  $timestampText = $null
  $rawTimestamp = $marker.timestamp
  if ($rawTimestamp -is [datetime]) {
    $timestampText = $rawTimestamp.ToString('o')
  } else {
    $timestampText = [string]$rawTimestamp
    $parsedTimestamp = [datetime]::MinValue
    if ([datetime]::TryParse($timestampText, [System.Globalization.CultureInfo]::InvariantCulture,
        [System.Globalization.DateTimeStyles]::RoundtripKind, [ref]$parsedTimestamp)) {
      $timestampText = $parsedTimestamp.ToString('o')
    } else {
      $result.errors += "marker timestamp '$timestampText' is not a parseable ISO date"
      $timestampText = $null
    }
  }
  $result.timestamp = $timestampText
  # --- P-18 sanity: the staged profile must point at MyWork 0.2.0 tarballs ---
  $manifestPath = Join-Path $Profile 'package.json'
  if (Test-Path -LiteralPath $manifestPath) {
    $manifest = Read-Json $manifestPath
    $mywork = @()
    if ($manifest.PSObject.Properties.Name -contains 'dependencies') {
      foreach ($name in $manifest.dependencies.PSObject.Properties.Name) {
        if ($name -like '@dsh-mywork/*') { $mywork += [string]$manifest.dependencies.$name }
      }
    }
    $stale = @($mywork | Where-Object { $_ -match '0\.1\.0' })
    if ($stale.Count -gt 0) { $result.errors += "staged profile still points at MyWork 0.1.0 tarballs (P-18 pending): $($stale -join ', ')" }
    $result.repointedTo02 = ($mywork.Count -gt 0 -and $stale.Count -eq 0)
  }
  $result.ready = ($result.errors.Count -eq 0)
  if ($result.ready) { Write-Step "staged profile validation: PASS (schema v$schemaVersion, marker $($result.markerPath))" }
  else { Write-Step "staged profile validation: REFUSED -- $($result.errors -join '; ')" }
  return $result
}

function Assert-StagedProfileForSwitch {
  if ($SkipProfileSwap) {
    Write-Step 'WARNING: -SkipProfileSwap set -- the launcher is switched WITHOUT the profile; NOT a complete cutover, verification will likely fail (diagnostics/staging only).'
    return $null
  }
  $validation = Get-StagedProfileValidation -Profile $StagedProfile
  if (-not $validation.ready) {
    throw ('staged profile is not validated; refusing switch. Marker: ' + $validation.markerPath + '. Errors: ' + ($validation.errors -join '; '))
  }
  return $validation
}

# ===========================================================================
# Section 4. Critical files / data dirs (OQ-6)
# ===========================================================================

$script:CriticalFiles = @(
  'bin\dsh.cmd', 'bin\dsh-web.cmd', 'bin\dsh-guard.mjs',
  'profiles\web\package.json', 'profiles\web\pnpm-lock.yaml', 'profiles\web\cordis.patch.yml',
  'profiles\web\cordis.yml', 'profiles\web\pnpm-workspace.yaml',
  'settings.yaml', 'dsh-web-settings-legacy-import.json', 'pet.json', 'skin-center-active.json'
)
$script:HashOnlyFiles = @('.credentials.yaml', '.anonymous-user-id')
$script:StateDirs = @('sessions', 'storages', 'dsh-mywork', 'task-board')

function Get-CriticalManifest {
  Write-Step 'backup: hashing live launcher/profile critical files'
  $files = @()
  foreach ($relative in $script:CriticalFiles) {
    $source = Join-Path $LiveHome $relative
    $exists = Test-Path -LiteralPath $source -PathType Leaf
    $files += [ordered]@{
      path = $relative
      exists = $exists
      sha256 = if ($exists) { Get-Sha256 $source } else { $null }
      bytes = if ($exists) { (Get-Item -LiteralPath $source).Length } else { $null }
    }
  }
  $hashOnly = @()
  foreach ($relative in $script:HashOnlyFiles) {
    $source = Join-Path $LiveHome $relative
    $exists = Test-Path -LiteralPath $source -PathType Leaf
    $hashOnly += [ordered]@{ path = $relative; exists = $exists; sha256 = if ($exists) { Get-Sha256 $source } else { $null } }
  }
  return [ordered]@{ home = $LiveHome; capturedAt = (Get-Date -Format o); files = $files; hashOnly = $hashOnly }
}

function Copy-CriticalFiles {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $manifest = Get-CriticalManifest
  foreach ($file in $manifest.files) {
    if (-not $file.exists) { continue }
    $destination = Join-Path (Join-Path $Dir 'backup') $file.path
    $parent = Split-Path -Parent $destination
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Copy-Item -LiteralPath (Join-Path $LiveHome $file.path) -Destination $destination -Force
    if ((Get-Sha256 $destination) -ne $file.sha256) { throw "backup copy hash mismatch for $($file.path)" }
  }
  Write-Json (Join-Path $Dir 'reports\critical-hashes.before.json') $manifest
  Write-Step ('backup: ' + (@($manifest.files | Where-Object { $_.exists }).Count) + ' critical file(s) copied and hash-verified (credentials: hash-only)')
  return $manifest
}

function Get-TreeManifest {
  param([Parameter(Mandatory = $true)][string]$Root, [switch]$NoHash)
  $manifest = [ordered]@{ root = $Root; generatedAt = (Get-Date -Format o); files = @(); filesCount = 0; bytes = 0 }
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return $manifest }
  $items = @()
  foreach ($file in @(Get-ChildItem -LiteralPath $Root -Recurse -File -ErrorAction SilentlyContinue)) {
    $entry = [ordered]@{ path = $file.FullName.Substring($Root.Length).TrimStart('\'); bytes = $file.Length }
    if (-not $NoHash) { $entry.sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    $items += $entry
  }
  $manifest.files = $items
  $manifest.filesCount = $items.Count
  # Sum by explicit index: Measure-Object cannot read OrderedDictionary keys as
  # properties (D-2 found by the P-21 drill on the first real state-dir manifest).
  $totalBytes = [long]0
  foreach ($entry in $items) { $totalBytes += [long]$entry['bytes'] }
  $manifest.bytes = $totalBytes
  return $manifest
}

function Copy-TreeWithJunctions {
  <#
    D-5 (found by the P-21 drill): plain robocopy follows junctions/reparse
    points, so copying a profile that contains `link:` deps expands external
    checkouts (and their node_modules) — the worker hung for minutes. This copies
    the real files with /XJ and recreates every directory junction at the
    destination with the same target. It also avoids /COPYALL, which needs the
    Manage Auditing right this session does not have.
  #>
  param([Parameter(Mandatory = $true)][string]$Source, [Parameter(Mandatory = $true)][string]$Destination)
  $parent = Split-Path -Parent $Destination
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  & robocopy $Source $Destination /E /XJ /COPY:DAT /R:1 /W:1 /MT:8 /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $Source -> $Destination failed (exit $LASTEXITCODE)" }
  $links = @(Get-ChildItem -LiteralPath $Source -Recurse -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 })
  $recreated = 0
  foreach ($link in $links) {
    $relative = $link.FullName.Substring($Source.Length).TrimStart('\')
    $destinationLink = Join-Path $Destination $relative
    $target = (Get-Item -LiteralPath $link.FullName -Force -ErrorAction SilentlyContinue).Target
    if ($target -is [array]) { $target = $target[0] }
    if (-not $target) { continue }
    if (Test-Path -LiteralPath $destinationLink) { Remove-Item -LiteralPath $destinationLink -Recurse -Force -ErrorAction SilentlyContinue }
    $linkParent = Split-Path -Parent $destinationLink
    if (-not (Test-Path -LiteralPath $linkParent)) { New-Item -ItemType Directory -Path $linkParent -Force | Out-Null }
    New-Item -ItemType Junction -Path $destinationLink -Target $target -Force | Out-Null
    $recreated += 1
  }
  return $recreated
}

function Compare-TreeManifests {
  param([Parameter(Mandatory = $true)][object]$Before, [Parameter(Mandatory = $true)][object]$After)
  $beforeMap = @{}
  foreach ($file in @($Before.files)) { $beforeMap[$file.path] = $file }
  $afterMap = @{}
  foreach ($file in @($After.files)) { $afterMap[$file.path] = $file }
  $changed = @(); $removed = @(); $added = @()
  foreach ($path in $beforeMap.Keys) {
    if (-not $afterMap.ContainsKey($path)) { $removed += $path; continue }
    if ($beforeMap[$path].bytes -ne $afterMap[$path].bytes) { $changed += $path; continue }
    if ($beforeMap[$path].PSObject.Properties.Name -contains 'sha256') {
      if ($beforeMap[$path].sha256 -ne $afterMap[$path].sha256) { $changed += $path }
    }
  }
  foreach ($path in $afterMap.Keys) { if (-not $beforeMap.ContainsKey($path)) { $added += $path } }
  return [ordered]@{ changed = @($changed); removed = @($removed); added = @($added) }
}

function Backup-StateDirs {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $summary = @()
  foreach ($name in $script:StateDirs) {
    $source = Join-Path $LiveHome $name
    if (-not (Test-Path -LiteralPath $source)) { $summary += [ordered]@{ dir = $name; present = $false }; continue }
    $stats = Get-DirectoryStats $source
    if ($DryRun -and -not $DryRunFullCopy) {
      Write-Step ("backup[DRY-RUN]: would robocopy state dir '$name' ($($stats.files) files, $([math]::Round($stats.bytes / 1MB, 1)) MB) -> backup\state\$name")
      $summary += [ordered]@{ dir = $name; present = $true; dryRun = $true; files = $stats.files; bytes = $stats.bytes }
      continue
    }
    $destination = Join-Path (Join-Path $Dir 'backup\state') $name
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    Write-Step ("backup: robocopy state dir '$name' ($($stats.files) files, $([math]::Round($stats.bytes / 1MB, 1)) MB)")
    Copy-TreeWithJunctions -Source $source -Destination $destination | Out-Null
    $liveManifest = Get-TreeManifest -Root $source
    $backupManifest = Get-TreeManifest -Root $destination
    $diff = Compare-TreeManifests -Before $liveManifest -After $backupManifest
    if ($diff.changed.Count -gt 0 -or $diff.removed.Count -gt 0) {
      throw ("state backup verification failed for '$name': changed=$($diff.changed.Count) removed=$($diff.removed.Count)")
    }
    Write-Json (Join-Path $Dir ("reports\state-" + $name + ".json")) ([ordered]@{ live = $liveManifest; backup = $backupManifest; diff = $diff })
    Write-Step ("backup: state dir '$name' verified ($($liveManifest.filesCount) files, hash-equal)")
    $summary += [ordered]@{ dir = $name; present = $true; files = $liveManifest.filesCount; bytes = $liveManifest.bytes; verified = $true }
  }
  Write-Json (Join-Path $Dir 'reports\state-backup-summary.json') $summary
  return $summary
}

# ===========================================================================
# Section 5. Process discovery and identity-verified stop (OQ-3)
# ===========================================================================

function Find-PortOwners {
  $connections = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  $processIds = @($connections | Select-Object -ExpandProperty OwningProcess -Unique)
  $processes = @()
  foreach ($processId in $processIds) {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId=$processId") -ErrorAction SilentlyContinue
    if ($null -ne $process) { $processes += $process }
  }
  return $processes
}

function Test-LooksLikeDshWeb {
  param([Parameter(Mandatory = $true)][object]$Process)
  $commandLine = [string]$Process.CommandLine
  $isNode = ([string]$Process.Name) -ieq 'node.exe'
  $isDshWeb = $commandLine -match '(?i)(apps[\\/]cli[\\/](src[\\/]bin\.ts|lib[\\/]bin\.js)).*\bweb\b'
  return ($isNode -and $isDshWeb)
}

function Get-ProcessChain {
  param([Parameter(Mandatory = $true)][int]$StartProcessId)
  $chain = @()
  $currentId = $StartProcessId
  for ($depth = 0; $depth -lt 10 -and $currentId -gt 0; $depth += 1) {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId=$currentId") -ErrorAction SilentlyContinue
    if ($null -eq $process) { break }
    $chain += [ordered]@{
      processId = $process.ProcessId
      name = $process.Name
      executablePath = $process.ExecutablePath
      commandLine = $process.CommandLine
      parentProcessId = $process.ParentProcessId
    }
    $currentId = [int]$process.ParentProcessId
  }
  return $chain
}

function Get-GuiListenerReport {
  $owners = @(Find-PortOwners)
  if ($owners.Count -eq 0) { return $null }
  return [ordered]@{
    port = $Port
    processes = @($owners | ForEach-Object {
      [ordered]@{
        processId = $_.ProcessId
        name = $_.Name
        executablePath = $_.ExecutablePath
        commandLine = $_.CommandLine
        looksLikeDshWeb = (Test-LooksLikeDshWeb $_)
      }
    })
  }
}

function Wait-PortState {
  param([Parameter(Mandatory = $true)][bool]$Listening, [int]$TimeoutSec = 60, [string]$What = 'port')
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (((@(Find-PortOwners)).Count -gt 0) -eq $Listening) {
      Write-Step ("$What is " + $(if ($Listening) { 'listening' } else { 'free' }) + " on port $Port")
      return
    }
    Start-Sleep -Milliseconds 500
  }
  throw "timed out after $TimeoutSec s waiting for $What $Port (listening=$Listening)"
}

function Stop-GuiSafely {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $report = Get-GuiListenerReport
  if ($null -eq $report) {
    Write-Step "stop: nothing is listening on port $Port (already stopped)"
    return [ordered]@{ stopped = $false; reason = 'no listener'; port = $Port }
  }
  Write-Json (Join-Path $Dir 'reports\gui-process.json') $report
  foreach ($process in $report.processes) {
    if (-not $process.looksLikeDshWeb) {
      throw ("refusing to stop PID $($process.processId): it holds port $Port but does not look like `node ... dsh ... web`; command line: $($process.commandLine)")
    }
  }
  $chain = @(Get-ProcessChain -StartProcessId $report.processes[0].processId)
  Write-Json (Join-Path $Dir 'reports\listener-process-chain.json') $chain
  if ($DryRun) {
    Write-Step ('[DRY-RUN] would stop identity-verified PID(s): ' + (@($report.processes | ForEach-Object { $_.processId }) -join ', '))
    return [ordered]@{ stopped = $false; dryRun = $true; report = $report; chain = $chain }
  }
  foreach ($process in $report.processes) {
    Write-Step ("stop: stopping identity-verified dsh-web PID $($process.processId) (never a blind Get-Process kill)")
    Stop-Process -Id $process.processId -Force
  }
  Wait-PortState -Listening $false -TimeoutSec $StopTimeoutSec -What 'port'
  $orphans = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { [string]$_.CommandLine -match '(?i)apps[\\/]cli[\\/](src[\\/]bin\.ts|lib[\\/]bin\.js)' } |
    Select-Object ProcessId, CommandLine)
  return [ordered]@{
    stopped = $true
    port = $Port
    processes = @($report.processes | ForEach-Object { $_.processId })
    chain = $chain
    possibleOrphans = @($orphans | ForEach-Object { [ordered]@{ processId = $_.ProcessId; commandLine = $_.CommandLine } })
  }
}

# ===========================================================================
# Section 6. Profile swap / quarantine (OQ-1, OQ-6)
# ===========================================================================

function Get-QuarantinePath {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][string]$Suffix)
  return (Join-Path $Dir ('quarantine\profiles\web.' + $Suffix))
}

function Move-DirectorySafely {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [switch]$KeepSource
  )
  $stamp = & $script:NowStamp
  $parent = Split-Path -Parent $Destination
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  if ($DryRun) { return [ordered]@{ method = 'dry-run'; source = $Source; destination = $Destination } }
  try {
    Move-Item -LiteralPath $Source -Destination $Destination
    return [ordered]@{ method = 'rename'; source = $Source; destination = $Destination }
  } catch {
    Write-Step ("move: rename failed ($($_.Exception.Message)); falling back to robocopy + hash verify")
    $sourceManifest = Get-TreeManifest -Root $Source
    Copy-TreeWithJunctions -Source $Source -Destination $Destination | Out-Null
    $destinationManifest = Get-TreeManifest -Root $Destination
    $diff = Compare-TreeManifests -Before $sourceManifest -After $destinationManifest
    if ($diff.changed.Count -gt 0 -or $diff.removed.Count -gt 0) {
      throw "robocopy fallback verification failed for $Source (changed=$($diff.changed.Count), removed=$($diff.removed.Count))"
    }
    if ($KeepSource) { return [ordered]@{ method = 'copy-verified'; source = $Source; destination = $Destination; verified = $true } }
    $sibling = Join-Path (Split-Path -Parent $Source) ('.quarantine-source-' + $stamp)
    Move-Item -LiteralPath $Source -Destination $sibling
    return [ordered]@{ method = 'copy-verified'; source = $Source; destination = $Destination; sourceRenamedTo = $sibling; verified = $true }
  }
}

function Install-StagedProfile {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][object]$Validation)
  $liveProfile = Join-Path $LiveHome 'profiles\web'
  $quarantine = Get-QuarantinePath -Dir $Dir -Suffix ('pre-cutover-' + (& $script:NowStamp))
  Write-Step ("profile: quarantining live profile -> $quarantine")
  $moveOld = Move-DirectorySafely -Source $liveProfile -Destination $quarantine
  Write-Step ("profile: quarantine method = $($moveOld.method)")
  Write-Step ("profile: installing validated staged profile -> $liveProfile (copy; staging tree stays intact)")
  if ($DryRun) {
    Write-Json (Join-Path $Dir 'plans\profile-swap.json') ([ordered]@{
      quarantine = $quarantine; quarantineMethod = $moveOld.method; staged = $StagedProfile; liveProfile = $liveProfile
    })
    return [ordered]@{ quarantine = $quarantine; method = 'dry-run'; staged = $StagedProfile }
  }
  $sourceManifest = Get-TreeManifest -Root $StagedProfile
  Copy-TreeWithJunctions -Source $StagedProfile -Destination $liveProfile | Out-Null
  $liveManifest = Get-TreeManifest -Root $liveProfile
  $diff = Compare-TreeManifests -Before $sourceManifest -After $liveManifest
  if ($diff.changed.Count -gt 0 -or $diff.removed.Count -gt 0) {
    throw ("staged profile copy verification failed: changed=$($diff.changed.Count), removed=$($diff.removed.Count)")
  }
  Write-Step 'profile: staged profile installed and hash-verified'
  return [ordered]@{ quarantine = $quarantine; method = 'copy-verified'; staged = $StagedProfile; verified = $true }
}

function Restore-QuarantinedProfile {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][string]$Quarantine)
  $liveProfile = Join-Path $LiveHome 'profiles\web'
  $failed = Get-QuarantinePath -Dir $Dir -Suffix ('failed-cutover-' + (& $script:NowStamp))
  if (Test-Path -LiteralPath $liveProfile) {
    Write-Step ("rollback: moving the target profile aside -> $failed")
    Move-DirectorySafely -Source $liveProfile -Destination $failed | Out-Null
  }
  if (-not (Test-Path -LiteralPath $Quarantine)) { throw "rollback: quarantined old profile not found: $Quarantine -- manual recovery required" }
  Write-Step ("rollback: restoring the old profile $Quarantine -> $liveProfile")
  $restored = Move-DirectorySafely -Source $Quarantine -Destination $liveProfile
  Write-Step ("rollback: old profile restored (method $($restored.method))")
  return [ordered]@{ restoredFrom = $Quarantine; method = $restored.method; failedProfile = $failed }
}

# ===========================================================================
# Section 7. Launcher install / restore + entry points (OQ-4, OQ-9)
# ===========================================================================

function Get-TargetLauncherContent {
  $wrapperPath = Join-Path $LiveHome 'bin\start-target.cmd'
  return @(
    '@echo off',
    'rem Installed by cutover.ps1 v2 (campaign 29) -- target DSH 0.2.2-rc.5 launcher.',
    'rem Rollback: cutover.ps1 -Phase Rollback restores the previous dsh.cmd byte-for-byte.',
    'setlocal',
    'set "DSH_TARGET_ALLOW_WORKING_HOME=1"',
    ('set "DSH_TARGET_CLI_MODE=' + $CliEntryMode + '"'),
    ('call "' + $wrapperPath + '" %*'),
    'exit /b %ERRORLEVEL%'
  ) -join "`r`n"
}

function Install-TargetLauncher {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $binDir = Join-Path $LiveHome 'bin'
  foreach ($name in @('start-target.cmd', 'pnpm.cmd')) {
    $source = Join-Path $PSScriptRoot $name
    if (-not (Test-Path -LiteralPath $source)) { throw "draft file missing next to cutover.ps1: $name" }
    if ($DryRun) { Write-Step "[DRY-RUN] would copy $name -> $(Join-Path $binDir $name)"; continue }
    Copy-Item -LiteralPath $source -Destination (Join-Path $binDir $name) -Force
    Write-Step "launcher: installed $name into $binDir"
  }
  $content = Get-TargetLauncherContent
  $manifest = [ordered]@{
    installedAt = (Get-Date -Format o)
    cliEntryMode = $CliEntryMode
    launchArgs = $LaunchArgs
    files = @(
      [ordered]@{ path = 'bin\start-target.cmd'; sha256 = (Get-Sha256 (Join-Path $binDir 'start-target.cmd')) },
      [ordered]@{ path = 'bin\pnpm.cmd'; sha256 = (Get-Sha256 (Join-Path $binDir 'pnpm.cmd')) },
      [ordered]@{ path = 'bin\dsh-web.cmd'; sha256 = (Get-Sha256 (Join-Path $binDir 'dsh-web.cmd')); note = 'unchanged, delegates to bin\dsh.cmd' }
    )
  }
  if ($DryRun) {
    Write-Json (Join-Path $Dir 'plans\target-launcher.json') ([ordered]@{ target = (Join-Path $binDir 'dsh.cmd'); content = $content; manifest = $manifest })
    Write-Step '[DRY-RUN] would atomically replace bin\dsh.cmd with the target shim; dsh-web.cmd stays delegating (hash recorded)'
    return
  }
  $staged = Join-Path $binDir 'dsh.cmd.cutover-new'
  Set-Content -LiteralPath $staged -Value ($content + "`r`n") -Encoding ascii
  Move-Item -LiteralPath $staged -Destination (Join-Path $binDir 'dsh.cmd') -Force
  $manifest.files += [ordered]@{ path = 'bin\dsh.cmd'; sha256 = (Get-Sha256 (Join-Path $binDir 'dsh.cmd')); note = 'target shim after swap' }
  Write-Json (Join-Path $Dir 'reports\launcher-installed.json') $manifest
  Write-Step 'launcher: bin\dsh.cmd atomically replaced with the target shim (dsh-web.cmd still delegates to it)'
}

function Restore-OldLauncher {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $backupDir = Join-Path $Dir 'backup'
  $quarantine = Join-Path $Dir ('rollback-quarantine-' + (& $script:NowStamp))
  if (-not (Test-Path -LiteralPath $quarantine)) { New-Item -ItemType Directory -Path $quarantine -Force | Out-Null }
  foreach ($relative in @('bin\dsh.cmd', 'bin\dsh-web.cmd', 'bin\dsh-guard.mjs')) {
    $backupFile = Join-Path $backupDir $relative
    if (-not (Test-Path -LiteralPath $backupFile)) { Write-Step "rollback: no backup for $relative (absent before cutover; leaving current state)"; continue }
    if ($DryRun) { Write-Step "[DRY-RUN] would restore $relative (hash-verified)"; continue }
    Copy-Item -LiteralPath $backupFile -Destination (Join-Path $LiveHome $relative) -Force
    $expected = (Get-FileHash -LiteralPath $backupFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ((Get-Sha256 (Join-Path $LiveHome $relative)) -ne $expected) { throw "rollback restore hash mismatch for $relative" }
    Write-Step "rollback: restored $relative (sha256 verified)"
  }
  foreach ($name in @('start-target.cmd', 'pnpm.cmd')) {
    $path = Join-Path $LiveHome ('bin\' + $name)
    if (-not (Test-Path -LiteralPath $path)) { continue }
    if ($DryRun) { Write-Step "[DRY-RUN] would quarantine bin\$name"; continue }
    Move-Item -LiteralPath $path -Destination (Join-Path $quarantine $name) -Force
    Write-Step "rollback: quarantined bin\$name (never deleted)"
  }
}

function Get-EntryPointInventory {
  $inventory = [ordered]@{
    capturedAt = (Get-Date -Format o)
    binFiles = @()
    shortcuts = @()
    listenerChain = @()
    residualOldEntryPoints = @()
    controllable = @()
    # OQ-12: the exact one-command start and rollback, surfaced in the inventory
    # so the README/report and this machine-readable file cannot drift apart.
    newStartCommand = 'cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"'
    rollbackCommand = ('pwsh -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Phase Rollback -OwnerApproved')
    residualPolicy = 'OQ-12: owner shortcuts/desktop are NOT modified by the cutover; residuals are listed and accepted via -AcceptResidualEntryPoints'
  }
  foreach ($name in @('dsh.cmd', 'dsh-web.cmd', 'dsh-guard.mjs')) {
    $path = Join-Path $LiveHome ('bin\' + $name)
    $inventory.binFiles += [ordered]@{ path = ('bin\' + $name); exists = (Test-Path -LiteralPath $path); sha256 = (Get-Sha256 $path) }
  }
  $inventory.controllable += 'bin\dsh.cmd (replaced by the target shim during Switch)'
  $inventory.controllable += 'bin\dsh-web.cmd (delegates to bin\dsh.cmd; hash recorded, content unchanged)'
  $listener = Get-GuiListenerReport
  if ($null -ne $listener) { $inventory.listenerChain = @(Get-ProcessChain -StartProcessId $listener.processes[0].processId) }
  foreach ($entry in $inventory.listenerChain) {
    $commandLine = [string]$entry.commandLine
    if ($commandLine -match '(?i)pnpm.*--dir.*dsh\s+web') {
      $inventory.residualOldEntryPoints += [ordered]@{
        kind = 'console-command'
        processId = $entry.processId
        commandLine = $commandLine
        risk = 'R-1 RESIDUAL: this is the REAL live entry point. Starting it again after the cutover launches the OLD 0.2.0 runtime from the old checkout (port conflict / two servers / stale sessions).'
        ownerAction = 'AFTER CUTOVER DO NOT RUN this command. Start the GUI only with the new launcher: cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"'
      }
    }
  }
  if ($inventory.residualOldEntryPoints.Count -eq 0) {
    $inventory.residualOldEntryPoints += [ordered]@{
      kind = 'working-checkout'
      commandLine = 'pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web'
      risk = 'R-1 RESIDUAL: the old checkout remains runnable by hand; the cutover does not disable it (read-only boundary for that checkout).'
      ownerAction = 'AFTER CUTOVER use only cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"'
    }
  }
  $shortcutRoots = @(
    (Join-Path $env:USERPROFILE 'Desktop'),
    (Join-Path $env:PUBLIC 'Desktop'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
  )
  $shell = $null
  try { $shell = New-Object -ComObject WScript.Shell } catch { $shell = $null }
  foreach ($root in $shortcutRoots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($link in @(Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '(?i)dsh|deepseek|harness' })) {
      $target = $null; $arguments = $null
      if ($null -ne $shell) {
        try { $shortcut = $shell.CreateShortcut($link.FullName); $target = [string]$shortcut.TargetPath; $arguments = [string]$shortcut.Arguments } catch { $target = $null }
      }
      $exists = ($null -ne $target -and $target -ne '' -and (Test-Path -LiteralPath $target))
      $kind = 'unknown'
      if (-not $exists) { $kind = 'stale-missing-target' }
      elseif ($target -match '(?i)dsh-web\.cmd|dsh\.cmd|start-target\.cmd') { $kind = 'delegates-launcher' }
      elseif ($target -match '(?i)chrome|msedge|firefox') { $kind = 'browser-app' }
      elseif ($target -match '(?i)powershell|pwsh') { $kind = 'powershell-wrapper' }
      else { $kind = 'separate-app' }
      $inventory.shortcuts += [ordered]@{ path = $link.FullName; target = $target; arguments = $arguments; targetExists = $exists; kind = $kind }
      if ($kind -in @('powershell-wrapper', 'separate-app', 'stale-missing-target', 'browser-app')) {
        $inventory.residualOldEntryPoints += [ordered]@{
          kind = ('shortcut-' + $kind)
          path = $link.FullName
          target = $target
          risk = 'accepted residual (OQ-12): the cutover never modifies owner shortcuts/desktop; a shortcut may launch the old runtime or a separate frontend'
          ownerAction = 'AFTER CUTOVER start the GUI only via cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"; re-point/remove the shortcut only as a separate owner decision'
        }
      }
    }
  }
  return $inventory
}

# ===========================================================================
# Section 8. Start server detached / wait for port (OQ-2, OQ-5, OQ-8)
# ===========================================================================

function Start-DshWeb {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $launcher = Join-Path $LiveHome 'bin\dsh.cmd'
  $outLog = Join-Path $Dir 'logs\server.out.log'
  $errLog = Join-Path $Dir 'logs\server.err.log'
  $argumentLine = ($LaunchArgs -join ' ')
  if ($DryRun) {
    Write-Step "[DRY-RUN] would start detached: `"$launcher`" $argumentLine (logs: $outLog / $errLog)"
    return
  }
  Write-Step "start: `"$launcher`" $argumentLine"
  Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') `
    -ArgumentList ('/d /s /c "' + $launcher + '" ' + $argumentLine) `
    -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog | Out-Null
  Wait-PortState -Listening $true -TimeoutSec $PortTimeoutSec -What 'port'
  Start-Sleep -Seconds 2
}

# ===========================================================================
# Section 9. Verification with retries (OQ-8)
# ===========================================================================

function Invoke-RouteProbe {
  param([Parameter(Mandatory = $true)][string]$Path, [hashtable]$Headers = @{})
  try {
    $response = Invoke-WebRequest -Uri ('http://' + $ProbeHost + ':' + $Port + $Path) -Method GET -SkipHttpErrorCheck -TimeoutSec 10 -Headers $Headers
    $raw = $response.Content
    $text = if ($raw -is [byte[]]) { [System.Text.Encoding]::UTF8.GetString($raw) } else { [string]$raw }
    return [ordered]@{ path = $Path; status = [int]$response.StatusCode; contentType = [string]$response.Headers['Content-Type']; body = $text; error = $null }
  } catch {
    return [ordered]@{ path = $Path; status = $null; contentType = $null; body = $null; error = $_.Exception.Message }
  }
}

function Get-MyworkRouteVerdict {
  $mywork = Invoke-RouteProbe -Path '/api/mywork/v1/board/snapshot'
  $control = Invoke-RouteProbe -Path '/api/nonexistent'
  $controlText = if ($null -ne $control.body) { ([string]$control.body).Trim() } else { '' }
  $controlGeneric = ($control.status -eq 401 -and $controlText -eq 'unauthorized')
  $myworkText = if ($null -ne $mywork.body) { ([string]$mywork.body).Trim() } else { '' }
  $json = $null
  try { $json = $myworkText | ConvertFrom-Json -ErrorAction Stop } catch { $json = $null }
  $keys = @()
  if ($null -ne $json -and $json -is [System.Management.Automation.PSCustomObject]) { $keys = @($json.PSObject.Properties.Name) }
  $verdict = 'FAIL'; $reason = ''
  if ($null -ne $mywork.error) { $reason = 'request failed: ' + $mywork.error }
  elseif ($controlGeneric -and $mywork.status -eq 401 -and $myworkText -eq 'unauthorized') {
    $reason = 'MyWork route answers exactly like the control route (generic unauthorized): the MyWork handler is not mounted'
  } elseif ($mywork.status -eq 200 -and $null -ne $json) { $verdict = 'PASS'; $reason = '200 with a JSON body' }
  elseif ($null -ne $json -and -not ($controlGeneric -and $myworkText -eq $controlText)) {
    $verdict = 'PASS-WITH-AUTH-REFUSAL'; $reason = "HTTP $($mywork.status) with a MyWork-shaped JSON refusal"
  } else { $reason = "HTTP $($mywork.status), body does not look like a MyWork envelope (keys: $($keys -join ','))" }
  return [ordered]@{ mywork = $mywork; control = $control; verdict = $verdict; reason = $reason; jsonKeys = $keys }
}

function Test-BootLog {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $text = ''
  foreach ($name in @('server.out.log', 'server.err.log')) {
    $path = Join-Path (Join-Path $Dir 'logs') $name
    if (Test-Path -LiteralPath $path) { $text += (Get-Content -LiteralPath $path -Raw) + "`n" }
  }
  $skipMarkers = @('skipping profile bundle', 'cannot resolve profile bundle', 'failed to import', 'did not activate')
  $found = @($skipMarkers | Where-Object { $text -match [regex]::Escape($_) })
  $myworkLines = @($text -split "`r?`n" | Where-Object { $_ -match 'dsh-mywork' } | Select-Object -First 40)
  return [ordered]@{
    bytes = $text.Length
    skipMarkersFound = $found
    dshMyworkLines = $myworkLines
    myworkMountLineFound = (@($myworkLines | Where-Object { $_ -match 'controller mounted' }).Count -gt 0)
    verdict = if ($found.Count -eq 0) { 'PASS' } else { 'FAIL' }
  }
}

function Test-ProfileInstalledAsStaged {
  param([Parameter(Mandatory = $true)][object]$Validation)
  $liveProfile = Join-Path $LiveHome 'profiles\web'
  $mismatches = @()
  $expectedHashMap = $Validation.marker.profileManifestHashes
  foreach ($relative in @('package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-lock.yaml')) {
    $live = Get-Sha256 (Join-Path $liveProfile $relative)
    $expected = $null
    if ($null -ne $expectedHashMap -and $expectedHashMap.PSObject.Properties.Name -contains $relative) { $expected = [string]$expectedHashMap.$relative }
    if ([string]::IsNullOrWhiteSpace($expected) -or $live -ne $expected.ToLowerInvariant()) { $mismatches += $relative }
  }
  return [ordered]@{ verdict = if ($mismatches.Count -eq 0) { 'PASS' } else { 'FAIL' }; mismatchedFiles = $mismatches }
}

function Test-StateDirsUntouched {
  <#
    OQ-17: after the switch, the state dirs must not have lost files. New or
    changed files are legitimate (the target may write new sessions); a removed
    file is data loss and fails verification.
  #>
  param([Parameter(Mandatory = $true)][string]$Dir)
  $result = [ordered]@{ dirs = @(); verdict = 'PASS'; removed = @(); missingManifests = @() }
  foreach ($name in $script:StateDirs) {
    $reportPath = Join-Path $Dir ('reports\state-' + $name + '.json')
    if (-not (Test-Path -LiteralPath $reportPath)) { $result.missingManifests += $name; continue }
    $report = Read-Json $reportPath
    $beforePaths = @{}
    foreach ($file in @($report.live.files)) { $beforePaths[[string]$file.path] = $true }
    $liveDir = Join-Path $LiveHome $name
    $currentPaths = @{}
    if (Test-Path -LiteralPath $liveDir) {
      foreach ($file in @(Get-ChildItem -LiteralPath $liveDir -Recurse -File -ErrorAction SilentlyContinue)) {
        $currentPaths[$file.FullName.Substring($liveDir.Length).TrimStart('\')] = $true
      }
    }
    $removed = @()
    foreach ($path in $beforePaths.Keys) { if (-not $currentPaths.ContainsKey($path)) { $removed += $path } }
    $result.dirs += [ordered]@{ dir = $name; before = $beforePaths.Count; current = $currentPaths.Count; removed = @($removed) }
    $result.removed += @($removed)
  }
  if ($result.removed.Count -gt 0) { $result.verdict = 'FAIL' }
  return $result
}

function Invoke-VerifyChecks {
  param([Parameter(Mandatory = $true)][string]$Dir, [object]$Validation = $null)
  $checks = [ordered]@{ attempts = @(); startedAt = (Get-Date -Format o) }
  $local = [bool]$DryRun
  $maxAttempts = if ($local) { 1 } else { [Math]::Max(1, $VerifyAttempts) }
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt += 1) {
    $round = [ordered]@{ attempt = $attempt; failures = @() }
    $listener = Get-GuiListenerReport
    $round.listener = $listener
    if ($null -eq $listener) { $round.failures += "nothing is listening on port $Port" }
    else {
      $allDshWeb = (@($listener.processes | Where-Object { -not $_.looksLikeDshWeb })).Count -eq 0
      $round.listenerLooksDshWeb = $allDshWeb
      if (-not $allDshWeb) { $round.failures += "the process on port $Port is not a dsh web server" }
      $round.listenerChain = @(Get-ProcessChain -StartProcessId $listener.processes[0].processId)
      $targetProcess = @($round.listenerChain | Where-Object { [string]$_.commandLine -match [regex]::Escape($TargetCheckout) }).Count -gt 0
      $round.targetCheckoutInChain = $targetProcess
      if (-not $targetProcess) { $round.failures += "the listener chain does not contain the target checkout $TargetCheckout" }
    }
    $round.bootLog = Test-BootLog -Dir $Dir
    if ($round.bootLog.verdict -ne 'PASS') { $round.failures += 'boot log contains silent-skip markers' }
    if ($null -ne $Validation) {
      $round.stagedProfileInstalled = Test-ProfileInstalledAsStaged -Validation $Validation
      if ($round.stagedProfileInstalled.verdict -ne 'PASS') { $round.failures += ('live profile does not match the validated staged profile: ' + ($round.stagedProfileInstalled.mismatchedFiles -join ', ')) }
    }
    # OQ-17: the profile swap must not have touched the state dirs (no removed
    # files; additions are legitimate target-side writes).
    $round.stateDirs = Test-StateDirsUntouched -Dir $Dir
    if ($round.stateDirs.verdict -ne 'PASS') {
      $round.failures += ('state dirs lost files (OQ-17 data-loss guard): ' + (@($round.stateDirs.removed | Select-Object -First 10) -join ', '))
    }
    if ($local -and -not $ProbeHttp) { $round.http = [ordered]@{ skipped = $true; reason = 'DryRun without -ProbeHttp' } }
    else {
      $round.http = Get-MyworkRouteVerdict
      if ($round.http.verdict -notin @('PASS', 'PASS-WITH-AUTH-REFUSAL')) { $round.failures += ('MyWork route: ' + $round.http.reason) }
    }
    if (-not $local) {
      try {
        $originProbe = Invoke-RouteProbe -Path '/api/mywork/v1/board/snapshot' -Headers @{ Origin = 'http://foreign.example' }
        $round.posture = [ordered]@{ foreignOriginStatus = $originProbe.status; verdict = if ($originProbe.status -eq 403) { 'PASS' } else { 'FAIL' } }
        if ($round.posture.verdict -eq 'FAIL') { $round.failures += 'foreign Origin was not rejected with 403' }
      } catch { $round.posture = [ordered]@{ error = $_.Exception.Message; verdict = 'SKIPPED' } }
    } else {
      $round.posture = [ordered]@{ skipped = $true; reason = 'DryRun: posture checked after the real switch' }
    }
    $checks.attempts += $round
    if ($local) {
      # A dry run must not judge the LIVE (old 0.2.0-rc.2) server with target
      # expectations: record every observation (including "the target is not
      # running yet") but leave the verdict as DRY-RUN.
      $checks.verdict = 'DRY-RUN'
      break
    }
    if ($round.failures.Count -eq 0) { $checks.verdict = 'PASS'; break }
    $checks.verdict = 'FAIL'
    if ($attempt -lt $maxAttempts) {
      Write-Step ("verify: attempt $attempt/$maxAttempts failed (" + ($round.failures -join '; ') + '); retrying in ' + $VerifyIntervalSec + ' s')
      Start-Sleep -Seconds $VerifyIntervalSec
    }
  }
  $checks.finishedAt = (Get-Date -Format o)
  Write-Json (Join-Path $Dir 'reports\verify-report.json') $checks
  return $checks
}

# ===========================================================================
# Section 10. Registry v2 (OQ-7; aligned with P-17 migration-registry.json)
# ===========================================================================

function New-RegistryDraft {
  param([Parameter(Mandatory = $true)][object]$CriticalManifest, [object]$Validation = $null)
  $liveManifest = Read-Json (Join-Path $LiveHome 'profiles\web\package.json')
  $p17Registry = 'C:\DSH-Backups\migration-20261119-rc5\migration-registry.json'
  $p17 = $null
  if (Test-Path -LiteralPath $p17Registry) { try { $p17 = Read-Json $p17Registry } catch { $p17 = $null } }
  $liveHashes = [ordered]@{}
  foreach ($file in $CriticalManifest.files) {
    if ($file.path -like 'profiles\web\*') { $liveHashes[(Split-Path -Leaf $file.path)] = $file.sha256 }
  }
  $stagedHashes = [ordered]@{}
  $stagedValidated = $false
  if ($null -ne $Validation) {
    $stagedValidated = [bool]$Validation.ready
    foreach ($key in @($Validation.hashes.Keys)) { $stagedHashes[[string]$key] = $Validation.hashes[$key].actual }
  }
  return [ordered]@{
    campaign = '29'
    slice = 'M3 cutover (P-23) - registry draft written BEFORE the switch'
    created = (Get-Date -Format o)
    cutover = $false
    stagingHome = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $StagedProfile))
    profile = 'web'
    source = [ordered]@{
      kind = 'live profile (quarantined by rename during Switch; never deleted)'
      liveProfile = (Join-Path $LiveHome 'profiles\web')
      liveManifestHashes = $liveHashes
      liveManifest = [ordered]@{ dependencies = $liveManifest.dependencies; bundles = $liveManifest.dsh.profile.bundles }
      backupPath = if ($script:CutoverDirForRegistry) { Join-Path $script:CutoverDirForRegistry 'backup' } else { $null }
      entryPoints = $null
    }
    # OQ-11: accepted launcher CLI form + explicit record of which was used.
    launcher = [ordered]@{
      cliEntryMode = $CliEntryMode
      decision = 'OQ-11: source form (pinned node --import tsx/esm apps/cli/src/bin.ts) is the accepted launcher; built (apps/cli/lib/bin.js) is a documented fallback only'
      builtFallbackAllowed = [bool]$AllowBuiltCliFallback
      startCommand = 'bin\dsh.cmd (target shim) -> bin\start-target.cmd -> source CLI'
    }
    markerSchemaVersion = $script:MarkerSchemaVersion
    # OQ-14: retention/ACL policy is part of the registry, not a hidden habit.
    retention = $script:RetentionPolicy
    # OQ-18/OQ-19/OQ-21: schema freeze, evidence ownership, P-21 marker lifecycle.
    policy = $script:CutoverPolicy
    # OQ-17: data dirs stay in place; never replaced by the profile swap.
    stateDirs = [ordered]@{
      dirs = @($script:StateDirs)
      policy = 'never replaced by the profile swap; covered by the state backup/snapshot; no data deletion'
    }
    target = [ordered]@{
      dshVersion = '0.2.2-rc.5'
      dshCommit = $TargetCommit
      checkout = $TargetCheckout
      cliEntry = if ($CliEntryMode -eq 'source') { "$TargetCheckout/apps/cli/src/bin.ts" } else { "$TargetCheckout/apps/cli/lib/bin.js" }
      cliEntryMode = $CliEntryMode
      node = $PinnedNode
      nodeVersion = $PinnedNodeVersion
    }
    stagedProfile = [ordered]@{
      path = $StagedProfile
      validationMarker = (Join-Path $StagedProfile $ValidationMarker)
      validated = $stagedValidated
      markerSchemaVersion = if ($null -ne $Validation) { $Validation.schemaVersion } else { $null }
      markerHashes = $stagedHashes
      myworkPackTarballs = if ($null -ne $Validation) { @($Validation.myworkPackTarballs) } else { @() }
      bootStderrLog = if ($null -ne $Validation) { $Validation.bootStderrLog } else { $null }
      noSkippedBundles = if ($null -ne $Validation) { $Validation.noSkippedBundles } else { $null }
      p19Acceptance = if ($null -ne $Validation) { $Validation.p19Acceptance } else { $null }
      p21DrillEvidenceId = if ($null -ne $Validation) { $Validation.p21DrillEvidenceId } else { $null }
      timestamp = if ($null -ne $Validation -and $Validation.Contains('timestamp')) { $Validation['timestamp'] } else { $null }
      headSha = if ($null -ne $Validation -and $null -ne $Validation.marker) { $Validation.marker.headSha } else { $null }
    }
    bundles = if ($null -ne $p17 -and $null -ne $p17.bundles) { @($p17.bundles) } else { @() }
    inventoryDecisions = [ordered]@{
      decisionDoc = '.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p17-staging-decisions.md'
      versionExemptions = 0
      source = if ($null -ne $p17) { $p17Registry } else { 'absent (P-17 registry not found)' }
    }
    switch = $null
    rollback = $null
    pending = @('P-22 freeze + owner permission', 'run -Phase Switch')
    notes = @('no secrets in this registry: credentials are hash-only in critical-hashes.before.json')
  }
}

function Write-Registry {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][object]$Registry)
  $path = Join-Path $Dir 'migration-registry.json'
  Write-Json $path $Registry
  Write-Step ('registry: written ' + $path)
  return $path
}

function Copy-RegistryToEvidence {
  param([Parameter(Mandatory = $true)][string]$Dir)
  if ([string]::IsNullOrWhiteSpace($EvidenceDir)) { return }
  if (-not (Test-Path -LiteralPath $EvidenceDir)) { New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null }
  $target = Join-Path $EvidenceDir ('cutover-' + (& $script:NowStamp))
  New-Item -ItemType Directory -Path $target -Force | Out-Null
  $source = Join-Path $Dir 'migration-registry.json'
  if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $target 'migration-registry.json') -Force }
  foreach ($report in @(Get-ChildItem -LiteralPath (Join-Path $Dir 'reports') -File -ErrorAction SilentlyContinue)) {
    Copy-Item -LiteralPath $report.FullName -Destination (Join-Path $target $report.Name) -Force
  }
  $lines = @()
  foreach ($file in @(Get-ChildItem -LiteralPath $target -File)) {
    $lines += ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + $file.Name)
  }
  Set-Content -LiteralPath (Join-Path $target 'SHA256SUMS.txt') -Value $lines -Encoding utf8
  Write-Step ('registry: immutable evidence copy -> ' + $target)
}

# ===========================================================================
# Section 11. Manual recovery (OQ-10)
# ===========================================================================

function Write-ManualRecoveryNote {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][string]$Reason)
  $liveProfile = Join-Path $LiveHome 'profiles\web'
  $note = @(
    '# MANUAL RECOVERY REQUIRED -- automatic rollback failed', '',
    ('Reason: ' + $Reason),
    ('Cutover directory: ' + $Dir), '',
    'The system is in an unknown mixed state. Do NOT start the GUI until these steps are done.', '',
    '## 1. Stop any running server (identity-verified, never blind kill)',
    '```powershell',
    ('$conn = Get-NetTCPConnection -State Listen -LocalPort ' + $Port + ' -ErrorAction SilentlyContinue'),
    'if ($conn) {',
    '  $procId = $conn[0].OwningProcess',
    '  Get-CimInstance Win32_Process -Filter "ProcessId=$procId" | Select-Object ProcessId,CommandLine',
    '  # Only if the command line is `node ... dsh ... web`:',
    '  Stop-Process -Id $procId -Force',
    '}',
    '```', '',
    '## 2. Inspect the profile state',
    '```powershell',
    ('Test-Path "' + $liveProfile + '\cutover-validation.json"'),
    ('Get-ChildItem "' + (Join-Path $Dir 'quarantine\profiles') + '"'),
    '```', '',
    '## 3. Restore the old profile (quarantine -> live)',
    '```powershell',
    ('if (Test-Path "' + $liveProfile + '") { Move-Item "' + $liveProfile + '" "' + (Join-Path $Dir 'quarantine\profiles\web.manual-failed') + '" }'),
    ('$old = Get-ChildItem "' + (Join-Path $Dir 'quarantine\profiles') + '" -Directory | Where-Object Name -like "web.pre-cutover-*" | Select-Object -First 1'),
    ('if ($old) { Move-Item $old.FullName "' + $liveProfile + '" }'),
    '```', '',
    '## 4. Restore the old launcher files from the backup (byte-for-byte, hash-verified)',
    '```powershell',
    ('Copy-Item "' + (Join-Path $Dir 'backup\bin\dsh.cmd') + '" "' + (Join-Path $LiveHome 'bin\dsh.cmd') + '" -Force'),
    ('Copy-Item "' + (Join-Path $Dir 'backup\bin\dsh-web.cmd') + '" "' + (Join-Path $LiveHome 'bin\dsh-web.cmd') + '" -Force'),
    ('Copy-Item "' + (Join-Path $Dir 'backup\bin\dsh-guard.mjs') + '" "' + (Join-Path $LiveHome 'bin\dsh-guard.mjs') + '" -Force'),
    '```', '',
    '## 5. Start the old runtime and verify the old baseline',
    '```powershell',
    ('cmd /c "' + (Join-Path $LiveHome 'bin\dsh-web.cmd') + '"'),
    '# Old 0.2.0-rc.2 runtime: /api/mywork/v1/board/snapshot and /api/nonexistent both answer 401 "unauthorized".',
    '```', '',
    '## 6. Mechanised path',
    ('pwsh -NoProfile -File "' + $PSCommandPath + '" -Phase Recover -CutoverDir "' + $Dir + '" -OwnerApproved'),
    'Then append the outcome to migration-registry.json under "rollback".'
  ) -join "`n"
  $path = Join-Path $Dir 'reports\manual-recovery.md'
  Set-Content -LiteralPath $path -Value $note -Encoding utf8
  Write-Step ('MANUAL RECOVERY NOTE WRITTEN: ' + $path)
  return $path
}

function Invoke-WorkerRecoverPhase {
  <#
    OQ-10/OQ-15: last-resort recovery. It detects which switch steps actually
    happened, so it also covers the "worker died" cases (S5/S6 staging):
      A. worker died before the profile swap  -> old profile intact, no
         quarantine: restore the launcher from backup and start the old server;
      B. worker died during/after the profile swap -> quarantined old profile
         exists: move the target/partial profile aside, restore the quarantine,
         restore the launcher, start the old server;
      C. anything else -> refuse (manual recovery note / owner intervention).
    The verdict is PASS only when the old baseline answers the generic control
    response and the restored launcher hash matches the backup.
  #>
  param([Parameter(Mandatory = $true)][string]$Dir)
  $script:CutoverDirForRegistry = $Dir
  $result = [ordered]@{ phase = 'Recover'; cutoverDir = $Dir; startedAt = (Get-Date -Format o); verdict = 'FAIL'; recoveryMode = $null }
  try {
    Initialize-Log -Dir $Dir -Name 'recover'
    Assert-PinnedNode
    Assert-LiveHome
    $liveProfile = Join-Path $LiveHome 'profiles\web'
    $liveMarker = Join-Path $liveProfile 'cutover-validation.json'
    $launcherBackup = Join-Path $Dir 'backup\bin\dsh.cmd'
    if (-not (Test-Path -LiteralPath $launcherBackup)) { throw 'manual recovery: launcher backup missing in the cutover directory -- owner intervention required' }
    $quarantineOld = @(Get-ChildItem -LiteralPath (Join-Path $Dir 'quarantine\profiles') -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like 'web.pre-cutover-*' } | Sort-Object LastWriteTime -Descending)
    $liveProfileExists = Test-Path -LiteralPath $liveProfile
    $liveMarkerInstalled = Test-Path -LiteralPath $liveMarker
    $result.preState = [ordered]@{
      liveProfileExists = $liveProfileExists
      liveValidationMarkerInstalled = $liveMarkerInstalled
      quarantineCandidates = @($quarantineOld | ForEach-Object { $_.FullName })
      launcherSha256 = (Get-Sha256 (Join-Path $LiveHome 'bin\dsh.cmd'))
      backupLauncherSha256 = (Get-Sha256 $launcherBackup)
    }
    $result.stop = Stop-GuiSafely -Dir $Dir

    if ($quarantineOld.Count -eq 0 -and $liveProfileExists -and -not $liveMarkerInstalled) {
      # Case A: worker died before/while quarantining; the old profile is intact.
      $result.recoveryMode = 'worker-died-before-profile-swap'
      Write-Step 'recover: old profile is intact (no quarantine, no target marker) -- launcher-only recovery'
    } elseif ($quarantineOld.Count -gt 0) {
      # Case B: the profile swap started. Move whatever is in the live path
      # aside (never delete), then restore the quarantined old profile.
      $result.recoveryMode = 'profile-swap-recovery'
      if ($liveProfileExists) {
        $failed = Get-QuarantinePath -Dir $Dir -Suffix ('manual-failed-' + (& $script:NowStamp))
        Write-Step ("recover: moving the live profile aside -> $failed")
        Move-DirectorySafely -Source $liveProfile -Destination $failed | Out-Null
        $result.failedProfileMovedTo = $failed
      }
      $restored = Move-DirectorySafely -Source $quarantineOld[0].FullName -Destination $liveProfile
      $result.restoredProfile = [ordered]@{ from = $quarantineOld[0].FullName; method = $restored.method }
      Write-Step ('recover: old profile restored from quarantine (method ' + $restored.method + ')')
    } else {
      throw 'manual recovery: target profile installed but no quarantined old profile found -- owner intervention required (see reports/manual-recovery.md)'
    }

    Restore-OldLauncher -Dir $Dir
    if ((Get-Sha256 (Join-Path $LiveHome 'bin\dsh.cmd')) -ne (Get-Sha256 $launcherBackup)) {
      throw 'manual recovery: restored launcher hash does not match the backup'
    }
    Start-DshWeb -Dir $Dir
    $mywork = Invoke-RouteProbe -Path '/api/mywork/v1/board/snapshot'
    $control = Invoke-RouteProbe -Path '/api/nonexistent'
    $result.oldBaseline = [ordered]@{ myworkStatus = $mywork.status; controlStatus = $control.status; note = 'old 0.2.0-rc.2 runtime: generic control answer expected' }
    $result.verdict = if ($control.status -in @(401, 404)) { 'PASS' } else { 'FAIL' }
    Write-Step ('recover: ' + $result.verdict + ' -- mode=' + $result.recoveryMode + '; old launcher restored and old server running')
  } catch {
    $result.error = $_.Exception.Message
    Write-Step ('recover: FAILED -- ' + $_.Exception.Message)
    try { Write-ManualRecoveryNote -Dir $Dir -Reason ('manual recovery failed: ' + $_.Exception.Message) | Out-Null } catch { }
    $result.verdict = 'FAIL'
  } finally {
    $result.finishedAt = (Get-Date -Format o)
    Write-Json (Join-Path $Dir 'reports\recover-result.json') $result
  }
  return $result
}

# ===========================================================================
# Section 12. Phases
# ===========================================================================

function Get-NewestCutoverDir {
  if (-not (Test-Path -LiteralPath $BackupRoot)) { return $null }
  $candidates = @(Get-ChildItem -LiteralPath $BackupRoot -Directory -Filter 'cutover-*' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
  if ($candidates.Count -eq 0) { return $null }
  return $candidates[0].FullName
}

function Resolve-CutoverDirForPhase {
  param([Parameter(Mandatory = $true)][string]$PhaseName)
  if ($CutoverDir -ne '') {
    if (-not (Test-Path -LiteralPath $CutoverDir -PathType Container)) { throw "cutover directory not found: $CutoverDir" }
    return (Resolve-Path -LiteralPath $CutoverDir).Path
  }
  $newest = Get-NewestCutoverDir
  if ($null -eq $newest) { throw "no cutover directory under $BackupRoot; run -Phase Prepare first (or pass -CutoverDir)" }
  Write-Step ("$PhaseName : using newest cutover directory " + $newest)
  return $newest
}

function Invoke-PreparePhase {
  Write-Step 'prepare: backup + registry(before switch) + entry points + staged profile validation'
  Test-OwnerApproval -Action 'write a cutover backup of the live launcher/profile/data dirs'
  Assert-PinnedNode
  Assert-TargetPrepared
  Assert-LiveHome
  $dir = New-CutoverWorkDir -Prefix 'cutover'
  $script:CutoverDirForRegistry = $dir
  Initialize-Log -Dir $dir -Name 'prepare'
  Write-Step ('prepare: cutover directory ' + $dir)
  $critical = Copy-CriticalFiles -Dir $dir
  $validation = Get-StagedProfileValidation -Profile $StagedProfile
  Write-Json (Join-Path $dir 'reports\staged-profile-validation.json') $validation
  $entryPoints = Get-EntryPointInventory
  Write-Json (Join-Path $dir 'reports\entrypoints.json') $entryPoints
  $stateSummary = if ($SkipStateBackup) { Write-Step 'backup: state dirs SKIPPED (-SkipStateBackup)'; @() } else { Backup-StateDirs -Dir $dir }
  $stateBytes = [long] 0
  foreach ($entry in $stateSummary) {
    if ($entry -is [System.Collections.IDictionary] -and $entry.Contains('bytes') -and $null -ne $entry['bytes']) { $stateBytes += [long]$entry['bytes'] }
  }
  # OQ-14: record the headroom verdict in Prepare; Switch enforces it.
  $headroom = Assert-DiskHeadroom -StateBytes $stateBytes
  Write-Json (Join-Path $dir 'reports\disk-headroom.json') $headroom
  $registry = New-RegistryDraft -CriticalManifest $critical -Validation $validation
  $registry.source.entryPoints = $entryPoints
  $registryPath = Write-Registry -Dir $dir -Registry $registry
  Copy-Item -LiteralPath $registryPath -Destination (Join-Path $dir 'reports\registry.before-switch.json') -Force
  $report = [ordered]@{
    phase = 'Prepare'
    cutoverDir = $dir
    targetCheckout = $TargetCheckout
    targetCommit = $TargetCommit
    stagedProfile = $StagedProfile
    stagedProfileReady = $validation.ready
    stagedProfileErrors = $validation.errors
    pinnedNode = $PinnedNode
    pinnedNodeVersion = $PinnedNodeVersion
    port = $Port
    launchArgs = $LaunchArgs
    cliEntryMode = $CliEntryMode
    listener = Get-GuiListenerReport
    entryPoints = $entryPoints
    stateBackup = $stateSummary
    diskHeadroom = $headroom
    retention = $script:RetentionPolicy
    dryRun = ($null -ne $script:DryRunRoot)
    preparedAt = (Get-Date -Format o)
  }
  Write-Json (Join-Path $dir 'reports\prepare-report.json') $report
  Write-Json (Join-Path $dir 'reports\window-plan.json') ([ordered]@{
    measuredStateBytes = $stateBytes
    measuredStateMB = [math]::Round($stateBytes / 1MB, 1)
    estimatedBackupSeconds = [math]::Ceiling($stateBytes / 1MB / 60)
    bootTimeoutSec = $PortTimeoutSec
    verifyAttempts = $VerifyAttempts
    diskHeadroom = $headroom
    retention = $script:RetentionPolicy
    announce = 'The GUI will be down while the worker stops it, swaps launcher+profile, starts the target and verifies; boot timeout <= ' + $PortTimeoutSec + ' s. Owner announces this window before Switch.'
  })
  Write-Step ('prepare: READY -- ' + $dir)
  return $dir
}

function Invoke-WorkerSwitchPhase {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $script:CutoverDirForRegistry = $Dir
  # $swapStarted flips only when the worker is about to stop the running GUI.
  # A failure BEFORE that point (wrong target HEAD, invalid marker, headroom,
  # identity of a stranger on the port, ...) must NOT trigger a rollback: there
  # is nothing to roll back, and a rollback attempt would stop an innocent
  # process. This is defect D-1 found by the P-21 drill.
  $swapStarted = $false
  $result = [ordered]@{
    phase = 'Switch'; cutoverDir = $Dir; startedAt = (Get-Date -Format o)
    success = $false; error = $null; rollback = $null; swapStarted = $false
    timings = [ordered]@{}
  }
  try {
    Write-Step 'switch: worker started (detached from the GUI-hosted session; OQ-2)'
    Initialize-Log -Dir $Dir -Name 'switch'
    Assert-PinnedNode
    Assert-TargetPrepared
    Assert-LiveHome
    # OQ-14: disk headroom is checked BEFORE anything is stopped.
    $stateBytes = Get-StateBackupBytes -Dir $Dir
    $headroom = Assert-DiskHeadroom -StateBytes $stateBytes -AlwaysThrow
    $result.headroom = $headroom
    Write-Json (Join-Path $Dir 'reports\disk-headroom.json') $headroom
    $validation = Assert-StagedProfileForSwitch
    if ($null -ne $validation) { Write-Json (Join-Path $Dir 'reports\staged-profile-validation.json') $validation }
    $entryPoints = Get-EntryPointInventory
    Write-Json (Join-Path $Dir 'reports\entrypoints.json') $entryPoints
    $residual = @($entryPoints.residualOldEntryPoints)
    if ($residual.Count -gt 0 -and -not $AcceptResidualEntryPoints) {
      throw ('residual old entry points exist and -AcceptResidualEntryPoints was not passed (OQ-9): ' + (($residual | ForEach-Object { $_.kind }) -join ', '))
    }
    $result.residualOldEntryPoints = $residual
    $critical = Read-Json (Join-Path $Dir 'reports\critical-hashes.before.json')
    $registry = New-RegistryDraft -CriticalManifest $critical -Validation $validation
    $registry.source.entryPoints = $entryPoints
    $registryPath = Write-Registry -Dir $Dir -Registry $registry
    Copy-Item -LiteralPath $registryPath -Destination (Join-Path $Dir 'reports\registry.before-switch.json') -Force
    Write-Step 'switch: registry written BEFORE the switch (OQ-7)'
    $result.timings.preSwitchCompletedAt = (Get-Date -Format o)
    $swapStarted = $true
    $result.swapStarted = $true
    $result.timings.swapWindowStartedAt = (Get-Date -Format o)
    $result.stop = Stop-GuiSafely -Dir $Dir
    $result.timings.stopCompletedAt = (Get-Date -Format o)
    if (-not $SkipProfileSwap) {
      $result.profile = Install-StagedProfile -Dir $Dir -Validation $validation
      $registry.notes += ('profile swapped: live profile quarantined at ' + $result.profile.quarantine)
    } else {
      $registry.notes += 'WARNING: -SkipProfileSwap used; launcher-only switch (not a complete cutover)'
    }
    $result.timings.profileSwapCompletedAt = (Get-Date -Format o)
    Install-TargetLauncher -Dir $Dir
    $result.timings.launcherInstalledAt = (Get-Date -Format o)
    Start-DshWeb -Dir $Dir
    $result.timings.targetRunningAt = (Get-Date -Format o)
    $verify = Invoke-VerifyChecks -Dir $Dir -Validation $validation
    $result.timings.verifyCompletedAt = (Get-Date -Format o)
    $result.downtimeSeconds = if ($result.timings.swapWindowStartedAt -and $result.timings.verifyCompletedAt) {
      [math]::Round(((Get-Date $result.timings.verifyCompletedAt) - (Get-Date $result.timings.swapWindowStartedAt)).TotalSeconds, 1)
    } else { $null }
    $result.verifyVerdict = $verify.verdict
    $registry.switch = [ordered]@{
      at = (Get-Date -Format o)
      verdict = $verify.verdict
      stop = $result.stop
      profile = $result.profile
      launchArgs = $LaunchArgs
      launcher = $registry.launcher
      markerSchemaVersion = $registry.markerSchemaVersion
      stagedProfile = $registry.stagedProfile
      diskHeadroom = $result.headroom
      stateDirs = $registry.stateDirs
      residualOldEntryPoints = $residual
    }
    if ($verify.verdict -in @('PASS', 'PASS-WITH-AUTH-REFUSAL')) {
      $registry.cutover = $true
      $registry.pending = @()
      $result.success = $true
      Write-Step 'switch: PASS -- target server running, profile matches the validated staged profile'
      Write-Registry -Dir $Dir -Registry $registry | Out-Null
      Copy-RegistryToEvidence -Dir $Dir
    } else {
      $registry.switch.verdict = 'FAIL'
      Write-Registry -Dir $Dir -Registry $registry | Out-Null
      throw 'verification failed after the switch'
    }
  } catch {
    $result.error = $_.Exception.Message
    $result.timings.failedAt = (Get-Date -Format o)
    Write-Step ('switch: FAILED -- ' + $_.Exception.Message)
    if ($swapStarted) {
      Write-Step 'switch: automatic rollback'
      try {
        $rollback = Invoke-WorkerRollbackPhase -Dir $Dir
        $result.rollback = $rollback.verdict
        if ($rollback.verdict -ne 'PASS') { Write-ManualRecoveryNote -Dir $Dir -Reason ('rollback verdict ' + $rollback.verdict) | Out-Null }
      } catch {
        $result.rollback = 'FAILED: ' + $_.Exception.Message
        Write-ManualRecoveryNote -Dir $Dir -Reason ('automatic rollback FAILED: ' + $_.Exception.Message) | Out-Null
      }
    } else {
      # Pre-switch failure: nothing was stopped, swapped or installed.
      $result.rollback = 'not-needed (pre-switch failure: nothing was stopped or swapped)'
      Write-Step 'switch: pre-switch failure -- no rollback needed (the running GUI and the profile are untouched)'
    }
  } finally {
    $result.finishedAt = (Get-Date -Format o)
    Write-Json (Join-Path $Dir 'reports\switch-result.json') $result
    if ($result.success) { exit 0 } else { exit 1 }
  }
}

function Start-DetachedWorker {
  param([Parameter(Mandatory = $true)][string]$Dir, [Parameter(Mandatory = $true)][string]$WorkerPhase)
  $pwshPath = (Get-Command pwsh -ErrorAction Stop).Source
  $arguments = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
    '-Phase', $WorkerPhase, '-Detached', '-CutoverDir', $Dir,
    '-LiveHome', $LiveHome, '-TargetCheckout', $TargetCheckout,
    '-PinnedNode', $PinnedNode, '-PinnedNodeVersion', $PinnedNodeVersion, '-TargetCommit', $TargetCommit,
    '-Port', [string]$Port, '-BackupRoot', $BackupRoot, '-StagedProfile', $StagedProfile,
    '-CliEntryMode', $CliEntryMode, '-PortTimeoutSec', [string]$PortTimeoutSec, '-StopTimeoutSec', [string]$StopTimeoutSec,
    '-ProbeHost', $ProbeHost,
    '-VerifyAttempts', [string]$VerifyAttempts, '-VerifyIntervalSec', [string]$VerifyIntervalSec
  )
  # D-3 (found by the P-21 drill): the launch arguments must reach the worker,
  # otherwise a drill/target launch silently falls back to `web` and opens a
  # browser / ignores --no-open.
  if ($LaunchArgs.Count -gt 0) { $arguments += @('-LaunchArgs') + @($LaunchArgs) }
  if ($NoOpen) { $arguments += '-NoOpen' }
  if ($EvidenceDir -ne '') { $arguments += @('-EvidenceDir', $EvidenceDir) }
  if ($AcceptResidualEntryPoints) { $arguments += '-AcceptResidualEntryPoints' }
  if ($SkipProfileSwap) { $arguments += '-SkipProfileSwap' }
  if ($AllowBuiltCliFallback) { $arguments += '-AllowBuiltCliFallback' }
  if ($AllowIncompleteP21Drill) { $arguments += '-AllowIncompleteP21Drill' }
  if ($FreeSpaceOverrideMB -ge 0) { $arguments += @('-FreeSpaceOverrideMB', [string]$FreeSpaceOverrideMB) }
  if ($MinFreeSpaceMarginMB -ne 1024) { $arguments += @('-MinFreeSpaceMarginMB', [string]$MinFreeSpaceMarginMB) }
  $out = Join-Path $Dir ('logs\' + $WorkerPhase.ToLowerInvariant() + '-worker.out.log')
  $err = Join-Path $Dir ('logs\' + $WorkerPhase.ToLowerInvariant() + '-worker.err.log')
  Write-Step ('worker: spawning detached pwsh (Start-Process -WindowStyle Hidden -PassThru): ' + $pwshPath)
  $worker = Start-Process -FilePath $pwshPath -ArgumentList $arguments -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $out -RedirectStandardError $err
  Write-Json (Join-Path $Dir ('reports\' + $WorkerPhase.ToLowerInvariant() + '-worker.json')) ([ordered]@{
    phase = $WorkerPhase; processId = $worker.Id; startedAt = (Get-Date -Format o); stdout = $out; stderr = $err
  })
  Write-Step ('worker: PID ' + $worker.Id + ' (detached; survival after the GUI stop is a staging-drill item, OQ-2)')
  return $worker
}

function Invoke-SwitchPhase {
  $dir = if ($CutoverDir -ne '') {
    if (-not (Test-Path -LiteralPath $CutoverDir -PathType Container)) { throw "cutover directory not found: $CutoverDir" }
    (Resolve-Path -LiteralPath $CutoverDir).Path
  } else { Invoke-PreparePhase }
  if ($DryRun) {
    Initialize-Log -Dir $dir -Name 'switch-dryrun'
    Assert-PinnedNode
    Assert-TargetPrepared
    Assert-LiveHome
    $validation = Get-StagedProfileValidation -Profile $StagedProfile
    Write-Json (Join-Path $dir 'reports\staged-profile-validation.json') $validation
    if (-not $validation.ready) {
      Write-Step ('[DRY-RUN] the real Switch would REFUSE: staged profile is not validated -- ' + ($validation.errors -join '; '))
    }
    $entryPoints = Get-EntryPointInventory
    Write-Json (Join-Path $dir 'reports\entrypoints.json') $entryPoints
    $stateBytes = Get-StateBackupBytes -Dir $dir
    $headroom = Assert-DiskHeadroom -StateBytes $stateBytes
    Write-Json (Join-Path $dir 'reports\disk-headroom.json') $headroom
    Write-Json (Join-Path $dir 'plans\switch-plan.json') ([ordered]@{
      sequence = @(
        ('1. validate staged profile marker schema v' + $script:MarkerSchemaVersion + ' (path/headSha/manifest hashes/mywork-pack tarballs/boot log/no-skipped-bundles/P-19/P-21)'),
        '2. disk headroom (live+backup volumes) before anything is stopped (OQ-14)',
        '3. write migration-registry.json (cutover:false) + immutable before-switch copy',
        ('4. identity-verified stop of the listener on port ' + $Port + ' (no blind kill); wait for port release; report orphans'),
        '5. quarantine live profiles\web by rename (robocopy /COPY:DAT fallback with hash verify)',
        '6. copy validated staged profile -> live profiles\web; hash-verify against the marker',
        '7. install bin\start-target.cmd + bin\pnpm.cmd; atomically replace bin\dsh.cmd with the target shim',
        ('8. start detached: dsh.cmd ' + ($LaunchArgs -join ' ')),
        '9. verify with retries: listener identity/chain, boot-log markers, MyWork envelope, posture, profile hashes, state-dir no-loss (OQ-17)',
        '10. on success: registry cutover:true + evidence copy; on failure: automatic reverse moves + launcher restore'
      )
      markerSchemaVersion = $script:MarkerSchemaVersion
      stagedProfileValidation = $validation
      diskHeadroom = $headroom
      plannedDshCmd = (Get-TargetLauncherContent)
      quarantine = (Get-QuarantinePath -Dir $dir -Suffix 'pre-cutover-<stamp>')
      launchArgs = $LaunchArgs
      launcher = [ordered]@{
        cliEntryMode = $CliEntryMode
        decision = 'OQ-11: source form accepted; built is documented fallback (-AllowBuiltCliFallback)'
      }
      retention = $script:RetentionPolicy
      oneCommandStart = 'cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"'
      oneCommandRollback = ('pwsh -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Phase Rollback -OwnerApproved')
      residualOldEntryPoints = $entryPoints.residualOldEntryPoints
    })
    Write-Step '[DRY-RUN] switch plan written; nothing was stopped, moved or started'
    return
  }
  Test-OwnerApproval -Action 'switch launcher and profile'
  # D-1 (found by the P-21 drill): pre-switch failures must be refused HERE,
  # before a detached worker is spawned -- otherwise the worker would fail and
  # (before the $swapStarted fix) attempt a rollback with nothing to roll back.
  Assert-PinnedNode
  Assert-TargetPrepared
  Assert-LiveHome
  if (-not (Test-Path -LiteralPath (Join-Path $dir 'reports\critical-hashes.before.json'))) {
    throw "cutover directory $dir is not prepared: run -Phase Prepare first (critical-hashes.before.json missing)"
  }
  $listenerPreflight = Get-GuiListenerReport
  if ($null -ne $listenerPreflight) {
    foreach ($process in $listenerPreflight.processes) {
      if (-not $process.looksLikeDshWeb) {
        throw ("pre-switch refusal: port $Port is held by PID $($process.processId) whose command line is not a dsh web server; refusing to stop a stranger (command line: $($process.commandLine))")
      }
    }
    Write-Step ('switch: preflight listener on port ' + $Port + ' is identity-verified (PID ' + (@($listenerPreflight.processes | ForEach-Object { $_.processId }) -join ', ') + ')')
  } else {
    Write-Step ('switch: preflight found nothing listening on port ' + $Port + ' (the worker will start the target without stopping a GUI)')
  }
  if (-not $SkipProfileSwap) {
    $validation = Get-StagedProfileValidation -Profile $StagedProfile
    Write-Json (Join-Path $dir 'reports\staged-profile-validation.json') $validation
    if (-not $validation.ready) { throw ('staged profile not validated; refusing switch: ' + ($validation.errors -join '; ')) }
  }
  $worker = Start-DetachedWorker -Dir $dir -WorkerPhase 'Switch'
  Write-Step ('switch: worker PID ' + $worker.Id + ' launched. THIS session may die when the GUI stops (expected, L-04).')
  Write-Step ('switch: progress ' + (Join-Path $dir 'logs\switch.log') + ' ; result ' + (Join-Path $dir 'reports\switch-result.json'))
  Write-Step ('switch: rollback command: pwsh -NoProfile -File "' + $PSCommandPath + '" -Phase Rollback -OwnerApproved')
  if ($WaitForWorker) {
    Write-Step ('switch: -WaitForWorker set; waiting up to ' + $WorkerWaitSec + ' s for switch-result.json')
    $deadline = (Get-Date).AddSeconds($WorkerWaitSec)
    while ((Get-Date) -lt $deadline) {
      $resultPath = Join-Path $dir 'reports\switch-result.json'
      if (Test-Path -LiteralPath $resultPath) {
        $switchResult = Read-Json $resultPath
        Write-Step ('switch: worker finished; success=' + $switchResult.success)
        if ($switchResult.success) { return } else { throw ('switch worker failed: ' + $switchResult.error) }
      }
      Start-Sleep -Seconds 2
    }
    throw 'switch: -WaitForWorker timed out'
  }
}

function Invoke-VerifyPhase {
  $dir = Resolve-CutoverDirForPhase -PhaseName 'verify'
  Initialize-Log -Dir $dir -Name 'verify'
  Write-Step 'verify: read-only checks with retries'
  if (-not $DryRun) { Assert-PinnedNode; Assert-TargetPrepared; Assert-LiveHome } else { Assert-LiveHome }
  $validation = $null
  $validationPath = Join-Path $dir 'reports\staged-profile-validation.json'
  if (Test-Path -LiteralPath $validationPath) {
    $validation = Read-Json $validationPath
    $fresh = Get-StagedProfileValidation -Profile $StagedProfile
    if ($fresh.ready) { $validation = $fresh }
  }
  $checks = Invoke-VerifyChecks -Dir $dir -Validation $validation
  $checks | ConvertTo-Json -Depth 10
  if ($checks.verdict -eq 'DRY-RUN') { Write-Step 'verify: DRY-RUN observations only'; return }
  if ($checks.verdict -in @('PASS', 'PASS-WITH-AUTH-REFUSAL')) { return }
  $last = $checks.attempts[-1]
  throw ('verify FAILED: ' + ($last.failures -join '; '))
}

function Invoke-WorkerRollbackPhase {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $script:CutoverDirForRegistry = $Dir
  $result = [ordered]@{ phase = 'Rollback'; cutoverDir = $Dir; startedAt = (Get-Date -Format o); verdict = 'FAIL' }
  try {
    Write-Step 'rollback: worker started'
    Initialize-Log -Dir $Dir -Name 'rollback'
    Assert-PinnedNode
    Assert-LiveHome
    $registryPath = Join-Path $Dir 'migration-registry.json'
    $registry = if (Test-Path -LiteralPath $registryPath) { Read-Json $registryPath } else { $null }
    $quarantine = @(Get-ChildItem -LiteralPath (Join-Path $Dir 'quarantine\profiles') -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like 'web.pre-cutover-*' } | Sort-Object LastWriteTime -Descending)
    if ($quarantine.Count -eq 0 -and -not $DryRun) { throw "rollback: no quarantined old profile in $Dir -- cannot reverse the profile swap" }
    $result.stop = Stop-GuiSafely -Dir $Dir
    if ($quarantine.Count -gt 0) { $result.profile = Restore-QuarantinedProfile -Dir $Dir -Quarantine $quarantine[0].FullName }
    else { Write-Step 'rollback[DRY-RUN]: would restore the quarantined old profile (none present in dry run)' }
    Restore-OldLauncher -Dir $Dir
    $critical = Read-Json (Join-Path $Dir 'reports\critical-hashes.before.json')
    $drift = @()
    foreach ($file in $critical.files) {
      if ($file.path -eq 'bin\dsh.cmd') { continue }
      $current = if ($file.exists) { Get-Sha256 (Join-Path $LiveHome $file.path) } else { $null }
      if ($current -ne $file.sha256) { $drift += $file.path }
    }
    $result.hashDrift = $drift
    if ($drift.Count -gt 0 -and -not $DryRun) { throw ('rollback restored hashes do not match the pre-cutover manifest: ' + ($drift -join ', ')) }
    # OQ-17: the rollback must also prove no state-dir file disappeared.
    $stateCheck = Test-StateDirsUntouched -Dir $Dir
    $result.stateDirs = $stateCheck
    if ($stateCheck.verdict -ne 'PASS' -and -not $DryRun) {
      throw ('rollback lost state files (OQ-17): ' + (@($stateCheck.removed | Select-Object -First 10) -join ', '))
    }
    Start-DshWeb -Dir $Dir
    $mywork = Invoke-RouteProbe -Path '/api/mywork/v1/board/snapshot'
    $control = Invoke-RouteProbe -Path '/api/nonexistent'
    $result.oldBaseline = [ordered]@{ myworkStatus = $mywork.status; controlStatus = $control.status; note = 'old 0.2.0-rc.2 runtime: MyWork not mounted, generic control answer is expected' }
    $result.verdict = if ($DryRun) { 'DRY-RUN' } elseif ($control.status -in @(401, 404)) { 'PASS' } else { 'FAIL' }
    if ($null -ne $registry) {
      $registry.cutover = $false
      $registry.rollback = [ordered]@{ at = (Get-Date -Format o); verdict = $result.verdict; stop = $result.stop; profile = $result.profile; hashDrift = $drift }
      $registry.pending = @('P-19/P-21 revalidation before another switch attempt')
      Write-Registry -Dir $Dir -Registry $registry | Out-Null
    }
    Write-Step ('rollback: ' + $result.verdict + ' -- old launcher/profile restored and old server running')
    Copy-RegistryToEvidence -Dir $Dir
  } finally {
    $result.finishedAt = (Get-Date -Format o)
    Write-Json (Join-Path $Dir 'reports\rollback-result.json') $result
  }
  return $result
}

function Invoke-RollbackPhase {
  $dir = Resolve-CutoverDirForPhase -PhaseName 'rollback'
  if ($DryRun) {
    Initialize-Log -Dir $dir -Name 'rollback-dryrun'
    Assert-PinnedNode
    Assert-LiveHome
    $quarantine = @(Get-ChildItem -LiteralPath (Join-Path $dir 'quarantine\profiles') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'web.pre-cutover-*' })
    Write-Step ('[DRY-RUN] quarantine candidates: ' + $quarantine.Count)
    Write-Step '[DRY-RUN] would stop the verified listener, move the target profile aside, restore the quarantined old profile, restore launcher files (hash-verified), start the old server and verify the old baseline.'
    return
  }
  Test-OwnerApproval -Action 'roll the launcher/profile back'
  $worker = Start-DetachedWorker -Dir $dir -WorkerPhase 'Rollback'
  Write-Step ('rollback: worker PID ' + $worker.Id + ' launched. Result: ' + (Join-Path $dir 'reports\rollback-result.json'))
  if ($WaitForWorker) {
    $deadline = (Get-Date).AddSeconds($WorkerWaitSec)
    while ((Get-Date) -lt $deadline) {
      $path = Join-Path $dir 'reports\rollback-result.json'
      if (Test-Path -LiteralPath $path) {
        $rollbackResult = Read-Json $path
        Write-Step ('rollback: worker finished; verdict=' + $rollbackResult.verdict)
        if ($rollbackResult.verdict -eq 'PASS') { return } else { throw ('rollback verdict ' + $rollbackResult.verdict) }
      }
      Start-Sleep -Seconds 2
    }
    throw 'rollback: -WaitForWorker timed out'
  }
}

function Invoke-RecoverPhase {
  $dir = Resolve-CutoverDirForPhase -PhaseName 'recover'
  if ($DryRun) { Write-Step '[DRY-RUN] would perform manual recovery; the template is reports/manual-recovery.md'; return }
  Test-OwnerApproval -Action 'perform manual recovery'
  $result = Invoke-WorkerRecoverPhase -Dir $dir
  if ($result.verdict -ne 'PASS') { throw ('recover verdict ' + $result.verdict) }
}

function Invoke-StatusPhase {
  $listener = Get-GuiListenerReport
  $latest = Get-NewestCutoverDir
  $livePackage = Join-Path $LiveHome 'profiles\web\package.json'
  $stagedValidation = Get-StagedProfileValidation -Profile $StagedProfile
  $status = [ordered]@{
    phase = 'Status'
    liveHome = $LiveHome
    port = $Port
    listener = $listener
    listenerChain = if ($null -ne $listener) { @(Get-ProcessChain -StartProcessId $listener.processes[0].processId) } else { @() }
    launcherSha256 = Get-Sha256 (Join-Path $LiveHome 'bin\dsh.cmd')
    dshWebSha256 = Get-Sha256 (Join-Path $LiveHome 'bin\dsh-web.cmd')
    launcherCliMode = $CliEntryMode
    launcherCliDecision = 'OQ-11: source is the accepted form; built is a documented fallback (-AllowBuiltCliFallback)'
    liveProfile = [ordered]@{
      path = (Join-Path $LiveHome 'profiles\web')
      markerInstalled = (Test-Path -LiteralPath (Join-Path $LiveHome 'profiles\web\cutover-validation.json'))
      packageManifestName = if (Test-Path -LiteralPath $livePackage) { (Read-Json $livePackage).name } else { $null }
    }
    targetCheckout = $TargetCheckout
    targetHead = if (Test-Path -LiteralPath (Join-Path $TargetCheckout '.git')) { (& git -C $TargetCheckout rev-parse HEAD 2>$null).Trim() } else { $null }
    stagedProfile = [ordered]@{
      path = $StagedProfile
      ready = $stagedValidation.ready
      markerSchemaVersion = $stagedValidation.schemaVersion
      supportedMarkerSchemaVersions = @($script:MarkerSchemaVersionsSupported)
      p19Acceptance = $stagedValidation.p19Acceptance
      p21DrillEvidenceId = $stagedValidation.p21DrillEvidenceId
      errors = $stagedValidation.errors
    }
    freeSpaceMB = [ordered]@{
      liveVolume = Get-FreeSpaceMB -Path $LiveHome
      backupVolume = Get-FreeSpaceMB -Path (Split-Path -Parent $BackupRoot)
      requiredMIN = if ($latest) { (Get-DiskHeadroom -StateBytes (Get-StateBackupBytes -Dir $latest)).requiredFreeMB } else { $null }
    }
    retention = $script:RetentionPolicy
    stateDirs = @($script:StateDirs)
    newestCutoverDir = $latest
    newestSwitchResult = if ($latest -and (Test-Path -LiteralPath (Join-Path $latest 'reports\switch-result.json'))) { Read-Json (Join-Path $latest 'reports\switch-result.json') } else { $null }
    newestRollbackResult = if ($latest -and (Test-Path -LiteralPath (Join-Path $latest 'reports\rollback-result.json'))) { Read-Json (Join-Path $latest 'reports\rollback-result.json') } else { $null }
    newestRecoverResult = if ($latest -and (Test-Path -LiteralPath (Join-Path $latest 'reports\recover-result.json'))) { Read-Json (Join-Path $latest 'reports\recover-result.json') } else { $null }
    dryRun = ($null -ne $script:DryRunRoot)
  }
  $status | ConvertTo-Json -Depth 10
}

# ===========================================================================
# Section 13. Entry point
# ===========================================================================
try {
  switch ($Phase) {
    'Prepare' { $dir = Invoke-PreparePhase; Write-Step ('prepare: READY -- ' + $dir); exit 0 }
    'Switch' {
      if ($Detached) { $dir = Resolve-CutoverDirForPhase -PhaseName 'switch'; Invoke-WorkerSwitchPhase -Dir $dir }
      else { Invoke-SwitchPhase }
      exit 0
    }
    'Verify' { Invoke-VerifyPhase; exit 0 }
    'Rollback' {
      if ($Detached) {
        $dir = Resolve-CutoverDirForPhase -PhaseName 'rollback'
        $result = Invoke-WorkerRollbackPhase -Dir $dir
        if ($result.verdict -eq 'PASS') { exit 0 } else { exit 1 }
      } else { Invoke-RollbackPhase }
      exit 0
    }
    'Recover' {
      if ($Detached) {
        $dir = Resolve-CutoverDirForPhase -PhaseName 'recover'
        $result = Invoke-WorkerRecoverPhase -Dir $dir
        if ($result.verdict -eq 'PASS') { exit 0 } else { exit 1 }
      } else { Invoke-RecoverPhase; exit 0 }
    }
    'Status' { Invoke-StatusPhase; exit 0 }
  }
} catch {
  Write-Host ('CUTOVER v2 DRAFT ERROR: ' + $_.Exception.Message) -ForegroundColor Red
  if ($script:LogPath) { Add-Content -LiteralPath $script:LogPath -Value ('ERROR: ' + $_.Exception.Message) -Encoding utf8 }
  exit 1
}
