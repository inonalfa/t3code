<#
.SYNOPSIS
  One bounded, manual, read-only pilot of the live event path. Not scheduled, sends nothing.

.DESCRIPTION
  Runs the event monitor a few times (--once each) against ONE allowlisted project, then the feed and the
  readiness report, in a fresh user-only directory. It prints counts and labels only: no ids, titles, URLs
  or credential data. Nothing is installed, scheduled, notified or written outside that directory.

  The credential file is the one you already hold. This script never opens it; the monitor reads it through
  its own checks (private file, exact read-only scope, resource, expiry). Strict mode is on: a bare token
  and a non-UUID environment id are refused.

  Run it WHILE something real happens in the allowlisted project (an agent finishes, fails, or asks for
  approval). The second and later polls are the ones that can see a transition; the first is a baseline.

.PARAMETER DryRun   Validate and print the plan. Creates nothing, contacts nothing.
.PARAMETER Cleanup  Delete the run directory when finished (rollback).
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
  [switch] $DryRun,
  [switch] $Cleanup
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$tools = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$monitorDir = Join-Path $tools 'alfa-event-monitor'
$towerDir = Join-Path $tools 'alfa-control-tower'

# ---- validate everything before touching anything -------------------------------------------------------
if ($EnvironmentId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') {
  throw 'EnvironmentId must be the lowercase environment UUID.'
}
if ($ProjectId -match '[,\s]') { throw 'Give exactly one ProjectId: the pilot watches one allowlisted project.' }
$uri = [Uri]$McpUrl
if ($uri.AbsolutePath -ne '/mcp') { throw 'McpUrl must end in /mcp.' }
if ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and @('localhost', '127.0.0.1', '[::1]') -contains $uri.Host)) {
  throw 'McpUrl must be https, or http on loopback.'
}
if (-not (Test-Path -LiteralPath $CredentialFile -PathType Leaf)) { throw 'CredentialFile does not exist.' }
foreach ($name in 'T3_MONITOR_TOKEN', 'T3_MONITOR_TOKEN_FILE') {
  if ([Environment]::GetEnvironmentVariable($name)) { throw "$name is set in this shell. Unset it: the pilot accepts only the checked credential file." }
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$run = Join-Path $WorkRoot "run-$stamp"
$state = Join-Path $run 'monitor-state.json'
$log = Join-Path $run 'notifications.jsonl'
$feedState = Join-Path $run 'feed-state.json'
$events = Join-Path $run 'events.json'

Write-Output 'ALFA control tower: one-shot read-only pilot'
Write-Output "  polls=$Polls wait=${WaitSeconds}s project=1 strict=on notifications=none scheduled=none"
Write-Output "  run directory: $run"
if ($DryRun) {
  Write-Output 'DRY RUN: nothing was created or contacted.'
  Write-Output "  would run: monitor --once x$Polls, feed, readiness; then print counts only."
  return
}

# ---- fresh user-only directory, created through the shared guard (refuses .t3/userdata, git worktrees) -----
$guard = "import { ensurePrivateDirectory, insideGitWorktree } from 'file:///$($monitorDir -replace '\\','/')/src/private-file.ts';" +
  "const d = process.argv[1]; if (insideGitWorktree(d)) { console.error('inside a git worktree'); process.exit(3); } ensurePrivateDirectory(d);"
if (Test-Path -LiteralPath $run) { throw 'Run directory already exists; refusing to reuse it.' }
& node --input-type=module -e $guard $run
if ($LASTEXITCODE -ne 0) { throw 'Could not create a private run directory outside the repository and T3 data.' }

# ---- environment for the child processes only (this script's own process) ------------------------------
$env:T3_MONITOR_MCP_URL = $McpUrl
$env:T3_MONITOR_CREDENTIAL_FILE = $CredentialFile
$env:T3_MONITOR_PROJECT_IDS = $ProjectId
$env:T3_MONITOR_ENVIRONMENT_ID = $EnvironmentId
$env:T3_MONITOR_STRICT = '1'
$env:T3_MONITOR_STATE_FILE = $state
$env:T3_MONITOR_NOTIFY_FILE = $log
$env:ALFA_EVENT_MONITOR_HOME = $run
$env:ALFA_CONTROL_TOWER_HOME = $run

$halted = $false
# Windows PowerShell 5.1 turns native stderr into a terminating error under 'Stop'; exit codes are checked instead.
$ErrorActionPreference = 'Continue'
try {
  for ($i = 1; $i -le $Polls; $i++) {
    Write-Output ("poll {0}/{1}{2}" -f $i, $Polls, $(if ($i -eq 1) { ' (baseline)' } else { '' }))
    Push-Location $monitorDir
    try { & node src/cli.ts --once 2> (Join-Path $run 'monitor.log'); $code = $LASTEXITCODE } finally { Pop-Location }
    Write-Output "  monitor exit code: $code (0 ok, 2 bad config or credential, 3 halted)"
    if ($code -ne 0) { $halted = $true; break }
    if ($i -lt $Polls) { Write-Output "  waiting ${WaitSeconds}s for a real transition..."; Start-Sleep -Seconds $WaitSeconds }
  }

  Push-Location $towerDir
  try {
    $feedJson = & node src/run-event-feed-cli.ts --environment $EnvironmentId --allow-project $ProjectId --source $log --state $feedState --out $events
    $feed = ($feedJson -join "`n") | ConvertFrom-Json
    $readyJson = & node src/readiness-cli.ts --environment $EnvironmentId --mcp-url $McpUrl --credential-file $CredentialFile --monitor-state $state --feed-state $feedState --events $events
    $ready = ($readyJson -join "`n") | ConvertFrom-Json
  } finally { Pop-Location }

  # ---- evidence only: labels and counts, never ids -----------------------------------------------------
  $lines = @()
  if (Test-Path -LiteralPath $log) { $lines = @(Get-Content -LiteralPath $log | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json }) }
  $bySource = @{ event = 0; reconcile = 0; monitor = 0 }
  foreach ($n in $lines) { if ($bySource.ContainsKey($n.source)) { $bySource[$n.source]++ } }
  $kinds = $lines | Group-Object kind | ForEach-Object { '{0}={1}' -f $_.Name, $_.Count }

  Write-Output ''
  Write-Output 'EVIDENCE (sanitized)'
  Write-Output ("  monitor halted: {0}" -f $halted)
  Write-Output ("  notices: total={0} from_events_poll={1} from_reconcile={2} monitor_status={3}" -f $lines.Count, $bySource['event'], $bySource['reconcile'], $bySource['monitor'])
  Write-Output ("  kinds: {0}" -f ($kinds -join ', '))
  Write-Output ("  feed: accepted={0} retained={1} shown_to_preflight={2} rejected_reasons={3} ready={4}" -f $feed.ingest.accepted, $feed.events.retained, $feed.events.shownToPreflight, (($feed.ingest.rejected.PSObject.Properties | ForEach-Object { '{0}={1}' -f $_.Name, $_.Value }) -join ','), $feed.ready)
  Write-Output ("  readiness: credential={0} monitor={1} blockers={2}" -f $ready.stages.credential.state, $ready.stages.monitor.health, ($ready.blockers -join ','))
  Write-Output ("  liveEventVerification label: {0}" -f $ready.liveEventVerification)
  $transition = ($bySource['event'] -gt 0) -and -not $halted
  Write-Output ''
  if ($transition) {
    Write-Output 'RESULT: a live events/poll transition was recorded (notices from the events source after the baseline).'
    Write-Output '        Confirm by hand that it matches what happened in T3 Code. One transition is not production evidence.'
  } else {
    Write-Output 'RESULT: UNVERIFIED. No live events/poll transition was recorded. Baseline and reconcile only prove contact.'
  }
  Write-Output 'Sent: no notices. Scheduled: nothing. Changed: nothing outside the run directory.'
} finally {
  foreach ($name in 'T3_MONITOR_MCP_URL', 'T3_MONITOR_CREDENTIAL_FILE', 'T3_MONITOR_PROJECT_IDS', 'T3_MONITOR_ENVIRONMENT_ID', 'T3_MONITOR_STRICT', 'T3_MONITOR_STATE_FILE', 'T3_MONITOR_NOTIFY_FILE', 'ALFA_EVENT_MONITOR_HOME', 'ALFA_CONTROL_TOWER_HOME') {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
  if ($Cleanup) {
    Remove-Item -LiteralPath $run -Recurse -Force -ErrorAction SilentlyContinue
    Write-Output 'Rollback: run directory deleted.'
  } else {
    Write-Output "Rollback: delete '$run' to remove every file this run made (it holds thread ids; keep it private)."
  }
}
