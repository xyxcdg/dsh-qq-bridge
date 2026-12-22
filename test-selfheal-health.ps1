# test-selfheal-health.ps1 - regression for the QQ health rule (no side effects).
# Fixtures are copied from real probe output captured on 2026-10-25:
#   good      : {"ok":true,"online":true,"good":true,"halfLogin":false,"nickname":"x"}
#   half-login: {"ok":true,"online":true,"good":false,"halfLogin":true,"nickname":""}
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'qq-health.ps1')

$fail = 0
function Check($name, $expected, $actual) {
  if ($expected -eq $actual) { "PASS  $name" }
  else { "FAIL  $name  expected=$expected actual=$actual"; $script:fail++ }
}

$healthy = '{"ok":true,"online":true,"good":true,"halfLogin":false,"userId":"2659580483","nickname":"Xilan"}' | ConvertFrom-Json
$halfLogin = '{"ok":true,"online":true,"good":false,"halfLogin":true,"userId":"2659580483","nickname":"","status":{"online":true,"good":true}}' | ConvertFrom-Json
$offline = '{"ok":true,"online":false,"good":false,"halfLogin":false,"userId":"2659580483","nickname":""}' | ConvertFrom-Json
$wsDead = '{"ok":false,"error":"ws: connect ECONNREFUSED 127.0.0.1:3001"}' | ConvertFrom-Json

Check 'healthy -> true' $true (Test-QqHealthy $healthy)
Check 'half-login -> false (the 2026-10-25 bug)' $false (Test-QqHealthy $halfLogin)
Check 'offline -> false' $false (Test-QqHealthy $offline)
Check 'ws refused -> false' $false (Test-QqHealthy $wsDead)
Check 'null probe -> false' $false (Test-QqHealthy $null)
Check 'nickname whitespace -> false' $false (Test-QqHealthy ('{"ok":true,"online":true,"good":true,"nickname":"   "}' | ConvertFrom-Json))
Check 'good missing but nickname ok -> true' $true (Test-QqHealthy ('{"ok":true,"online":true,"nickname":"Xilan"}' | ConvertFrom-Json))

Check 'reason healthy' 'healthy' (Get-QqHealthReason $healthy)
Check 'reason half-login' 'half-login (nickname empty, messages are NOT delivered; send_msg still returns retcode:0)' (Get-QqHealthReason $halfLogin)
Check 'reason offline' 'account-offline' (Get-QqHealthReason $offline)

# --- process discovery (the 2026-10-25 second bug: CommandLine match found 0) ---
$owners = @(Get-NapcatPortOwners)
$targets = @(Get-NapcatTargets)
Check 'port owners found without elevation' ($owners.Count -ge 1) ('owners=' + ($owners -join ','))
Check 'napcat targets not empty' ($targets.Count -ge 1) ('targets=' + ($targets -join ','))
Check 'targets include the 3001 owner' ($owners.Count -ge 1 -and ($targets -contains $owners[0])) ('owners=' + ($owners -join ',') + ' targets=' + ($targets -join ','))
Check 'targets superset of owners' (($owners | Where-Object { $targets -notcontains $_ }).Count -eq 0) ('owners=' + ($owners -join ',') + ' targets=' + ($targets -join ','))

if ($fail -eq 0) { "ALL PASS" } else { "FAILED: $fail" ; exit 1 }