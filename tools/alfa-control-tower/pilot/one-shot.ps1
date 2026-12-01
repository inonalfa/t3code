<#
.SYNOPSIS
  One bounded, manual, read-only pilot of the live event path. Not scheduled, sends nothing, deletes nothing.

.DESCRIPTION
  Runs the event monitor a few times (--once each) against ONE allowlisted project, then the feed, the
  readiness report and an evidence check, in a fresh user-only directory. It prints labels and counts only:
  no ids, titles, URLs, paths or credential data.

  The credential file is the one you already hold. This script never opens it; the monitor reads it through
  its own checks (private file, exact read-only scope, resource, expiry). Strict mode is on.

  This script never changes your PowerShell session: every variable it sets exists only in the child
  processes it starts. It deletes nothing, ever.

  Exit codes
    0   verified    a live events/poll transition was recorded and matched, on healthy polls
    10  unverified  healthy, but no proven live transition (or a gap, duplicate or rejected line)
    20  error       something is wrong (a poll failed, no contact, stale, feed or readiness failure)
    2   usage       a refused input; nothing was created or contacted

  Run it WHILE something real happens in the allowlisted project. Poll 1 is a baseline; only later polls can
  see a transition.

.PARAMETER DryRun   Validate inputs and the target directory (no writes, no network) and print the plan.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $McpUrl,
  [Parameter(Mandatory)] [string] $EnvironmentId,
  [Parameter(Mandatory)] [string] $ProjectId,
  [Parameter(Mandatory)] [string] $CredentialFile,
  [string] $WorkRoot = (Join-Path $env:LOCALAPPDATA 'alfa-pilot'),
  [ValidateRange(2, 5)] [int] $Polls = 3,
  [ValidateRange(15, 300)] [int] $WaitSeconds = 60,
  [switch] $DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Stop-Usage([string] $Message) {
  [Console]::Error.WriteLine("refused: $Message")
  exit 2
}

$tools = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$monitorDir = Join-Path $tools 'alfa-event-monitor'
$towerDir = Join-Path $tools 'alfa-control-tower'
$utf8 = New-Object System.Text.UTF8Encoding($false)

# ---- validate everything before touching anything ---------------------------------------------------------
if ($EnvironmentId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') {
  Stop-Usage 'EnvironmentId must be the lowercase environment UUID.'
}
if ($ProjectId -match '[,\s]') { Stop-Usage 'give exactly one ProjectId: the pilot watches one allowlisted project.' }
try { $uri = [Uri]$McpUrl } catch { Stop-Usage 'McpUrl is not a URL.' }
if ($uri.AbsolutePath -ne '/mcp') { Stop-Usage 'McpUrl must end in /mcp.' }
if ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and @('localhost', '127.0.0.1', '[::1]') -contains $uri.Host)) {
  Stop-Usage 'McpUrl must be https, or http on loopback.'
}
if (-not (Test-Path -LiteralPath $CredentialFile -PathType Leaf)) { Stop-Usage 'CredentialFile does not exist.' }
foreach ($name in 'T3_MONITOR_TOKEN', 'T3_MONITOR_TOKEN_FILE') {
  if ([Environment]::GetEnvironmentVariable($name)) { Stop-Usage "$name is set in this session. Unset it: the pilot accepts only the checked credential file." }
}
$node = (Get-Command node -ErrorAction SilentlyContinue)
if ($null -eq $node) { Stop-Usage 'node was not found on PATH.' }

# ---- run a native command with its own environment; never touches this session's variables ----------------
function Invoke-Node {
  param([string[]] $Arguments, [string] $WorkingDirectory, [hashtable] $ChildEnv = @{})
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $node.Source
  $psi.Arguments = ($Arguments | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
  $psi.WorkingDirectory = $WorkingDirectory
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $utf8
  $psi.StandardErrorEncoding = $utf8
  # The child starts from this session's environment, less anything that could steer the monitor, plus its own.
  foreach ($key in @($psi.EnvironmentVariables.Keys)) {
    if ($key -like 'T3_MONITOR_*' -or $key -like 'ALFA_*') { $psi.EnvironmentVariables.Remove($key) }
  }
  foreach ($key in $ChildEnv.Keys) { $psi.EnvironmentVariables[$key] = [string]$ChildEnv[$key] }
  $process = [System.Diagnostics.Process]::Start($psi)
  $outTask = $process.StandardOutput.ReadToEndAsync()
  $errTask = $process.StandardError.ReadToEndAsync()
  $process.WaitForExit()
  [pscustomobject]@{ ExitCode = $process.ExitCode; Stdout = $outTask.Result; Stderr = $errTask.Result }
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$runName = "run-$stamp"
$run = Join-Path $WorkRoot $runName
$checkArgs = @((Join-Path $monitorDir 'src\path-check.ts'), '--work-root', $WorkRoot, '--run', $run)
$check = Invoke-Node -Arguments $checkArgs -WorkingDirectory $monitorDir
if ($check.ExitCode -ne 0) {
  $why = try { (($check.Stdout | ConvertFrom-Json).reasons -join ', ') } catch { 'unreadable path check' }
  Stop-Usage "the target directory is not allowed ($why)."
}

Write-Output 'ALFA control tower: one-shot read-only pilot'
Write-Output "  polls=$Polls wait=${WaitSeconds}s project=1 strict=on notifications=none scheduled=none deletes=none"
Write-Output "  run directory: $runName (under the WorkRoot you gave; its full path is not printed)"
Write-Output '  target directory check: ok'
if ($DryRun) {
  Write-Output 'DRY RUN: nothing was created, written or contacted.'
  exit 0
}

# ---- create the fresh user-only directory through the shared guard ---------------------------------------
$create = Invoke-Node -Arguments ($checkArgs + '--create') -WorkingDirectory $monitorDir
if ($create.ExitCode -ne 0) { Stop-Usage 'could not create a private run directory.' }

$state = Join-Path $run 'monitor-state.json'
$log = Join-Path $run 'notifications.jsonl'
$feedState = Join-Path $run 'feed-state.json'
$events = Join-Path $run 'events.json'
$childEnv = @{
  T3_MONITOR_MCP_URL = $McpUrl
  T3_MONITOR_CREDENTIAL_FILE = $CredentialFile
  T3_MONITOR_PROJECT_IDS = $ProjectId
  T3_MONITOR_ENVIRONMENT_ID = $EnvironmentId
  T3_MONITOR_STRICT = '1'
  T3_MONITOR_STATE_FILE = $state
  T3_MONITOR_NOTIFY_FILE = $log
  ALFA_EVENT_MONITOR_HOME = $run
  ALFA_CONTROL_TOWER_HOME = $run
}

function Write-Utf8([string] $Path, [string] $Text) { [System.IO.File]::WriteAllText($Path, $Text, $utf8) }
function Log-Length { if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 } }

# ---- the polls: each one's stderr, state and new notices are kept in its own folder, never overwritten ---
$pollRecords = @()
for ($i = 1; $i -le $Polls; $i++) {
  Write-Output ('poll {0}/{1}{2}' -f $i, $Polls, $(if ($i -eq 1) { ' (baseline)' } else { '' }))
  $pollDir = Join-Path $run "poll-$i"
  New-Item -ItemType Directory -Path $pollDir | Out-Null
  $before = Log-Length
  $started = (Get-Date).ToUniversalTime()
  $result = Invoke-Node -Arguments @('src/cli.ts', '--once') -WorkingDirectory $monitorDir -ChildEnv $childEnv
  $ended = (Get-Date).ToUniversalTime()
  Write-Utf8 (Join-Path $pollDir 'monitor.log') $result.Stderr
  if (Test-Path -LiteralPath $state) { Copy-Item -LiteralPath $state -Destination (Join-Path $pollDir 'state-after.json') }
  $after = Log-Length
  if ($after -gt $before) {
    $bytes = [System.IO.File]::ReadAllBytes($log)
    $slice = New-Object byte[] ($after - $before)
    [Array]::Copy($bytes, $before, $slice, 0, $after - $before)
    [System.IO.File]::WriteAllBytes((Join-Path $pollDir 'notices.jsonl'), $slice)
  }
  $pollRecords += [pscustomobject]@{
    index = $i
    startedAt = $started.ToString('o')
    endedAt = $ended.ToString('o')
    exitCode = $result.ExitCode
  }
  Write-Output ("  monitor exit code: {0} (0 ok, 2 bad config or credential, 3 halted, 4 server unreachable)" -f $result.ExitCode)
  if ($result.ExitCode -ne 0) { break }
  if ($i -lt $Polls) { Write-Output "  waiting ${WaitSeconds}s for a real transition..."; Start-Sleep -Seconds $WaitSeconds }
}
Write-Utf8 (Join-Path $run 'polls.json') (ConvertTo-Json -InputObject @($pollRecords) -Compress)

# ---- feed and readiness, with the SAME explicit paths the monitor used -------------------------------------
$feed = Invoke-Node -WorkingDirectory $towerDir -ChildEnv $childEnv -Arguments @(
  'src/run-event-feed-cli.ts', '--environment', $EnvironmentId, '--allow-project', $ProjectId,
  '--source', $log, '--state', $feedState, '--out', $events)
Write-Utf8 (Join-Path $run 'feed-report.json') $feed.Stdout
$ready = Invoke-Node -WorkingDirectory $towerDir -ChildEnv $childEnv -Arguments @(
  'src/readiness-cli.ts', '--environment', $EnvironmentId, '--mcp-url', $McpUrl,
  '--credential-file', $CredentialFile, '--monitor-state', $state, '--feed-state', $feedState, '--events', $events)
Write-Utf8 (Join-Path $run 'readiness.json') $ready.Stdout
Write-Utf8 (Join-Path $run 'steps.json') (ConvertTo-Json -InputObject @{ feedExitCode = $feed.ExitCode; readinessExitCode = $ready.ExitCode } -Compress)

# ---- the verdict is computed by tested code, not here ----------------------------------------------------
$verdictRun = Invoke-Node -WorkingDirectory $towerDir -Arguments @('src/pilot-evidence-cli.ts', '--dir', $run, '--environment', $EnvironmentId)
$verdict = $null
try { $verdict = $verdictRun.Stdout | ConvertFrom-Json } catch { }
Write-Output ''
Write-Output 'EVIDENCE (sanitized)'
if ($null -eq $verdict) {
  Write-Output '  the evidence check produced no report'
  Write-Output 'RESULT: ERROR. Nothing here proves anything.'
  exit 20
}
$c = $verdict.counts
Write-Output ('  polls: {0} run, {1} with recorded contact' -f $c.polls, $c.pollsWithContact)
Write-Output ('  notices: total={0} from_events_poll={1} (baseline poll: {2}) from_reconcile={3} monitor_status={4}' -f $c.noticesTotal, $c.eventSourceNotices, $c.baselineEventNotices, $c.reconcileNotices, $c.monitorStatusNotices)
Write-Output ('  transitions: candidates={0} matched_in_feed={1}' -f $c.transitionCandidates, $c.transitionsMatchedInFeed)
Write-Output ('  feed exit={0} readiness exit={1}' -f $feed.ExitCode, $ready.ExitCode)
Write-Output ('  reasons: {0}' -f $(if (@($verdict.reasons).Count -eq 0) { '(none)' } else { @($verdict.reasons) -join ', ' }))
Write-Output ''
switch ($verdict.outcome) {
  'verified' {
    Write-Output 'RESULT: VERIFIED. A live events/poll transition was recorded on healthy polls, accepted by the feed under the same id.'
    Write-Output '        Confirm by hand that it matches what happened in T3 Code. One transition is not production evidence.'
  }
  'unverified' { Write-Output 'RESULT: UNVERIFIED. The polls were healthy, but no live events/poll transition is proven. A baseline and a reconcile prove contact only.' }
  default { Write-Output 'RESULT: ERROR. See the reasons above. Nothing here proves a live transition.' }
}
Write-Output 'Sent: no notices. Scheduled: nothing. Deleted: nothing. Changed: nothing outside the run directory.'
Write-Output "Keep '$runName' private (it holds thread ids). Delete it yourself when you no longer need it; this script never does."
exit ([int]$verdict.exitCode)
