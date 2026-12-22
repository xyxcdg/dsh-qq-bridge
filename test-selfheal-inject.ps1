# test-selfheal-inject.ps1 - proves the half-login branch really fires.
# Injects a fake qq-probe.cjs (half-login shape, copied from the real 2026-10-25
# probe output), runs qq-selfheal.ps1 -DryRun, asserts:
#   1) the log shows ACCOUNT UNHEALTHY (offline or half-login) with the half-login reason
#   2) the log shows DRYRUN: would kill node pids [<real napcat pid>]
#   3) NapCat was NOT touched (same pid listening on 3001)
# then restores the real probe and asserts it reports healthy again.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$probe = Join-Path $root 'qq-probe.cjs'
$probeBak = Join-Path $root 'qq-probe.cjs.bak-inject'
$log = Join-Path $root 'selfheal.log'
$restartStamp = Join-Path $root 'selfheal-restart.stamp'
$launchStamp = Join-Path $root 'watchdog-napcat.stamp'
$fails = 0
function Check($name, $cond, $extra) {
  if ($cond) { "PASS  $name" } else { "FAIL  $name  $extra"; $script:fails++ }
}

$pidBefore = (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
$linesBefore = (Get-Content $log).Count

Copy-Item $probe $probeBak -Force
$movedRestart = $false; $movedLaunch = $false
try {
  if (Test-Path $restartStamp) { Remove-Item $restartStamp -Force; $movedRestart = $true }
  if (Test-Path $launchStamp) { Rename-Item $launchStamp "$launchStamp.bak-inject" -Force; $movedLaunch = $true }

  @'
console.log(JSON.stringify({ok:true,online:true,good:false,halfLogin:true,userId:'2659580483',nickname:'',status:{online:true,good:true,stat:{}}}));
'@ | Set-Content $probe -Encoding utf8

  & (Join-Path $root 'qq-selfheal.ps1') -DryRun
  $new = (Get-Content $log) | Select-Object -Skip $linesBefore
  $txt = ($new -join "`n")
  Check 'log says ACCOUNT UNHEALTHY (offline or half-login)' ($txt -like '*ACCOUNT UNHEALTHY (offline or half-login)*') $txt
  Check 'log names half-login reason' ($txt -like '*half-login (nickname empty*') $txt
  Check 'log says DRYRUN would kill napcat' ($txt -like '*DRYRUN: would kill pids*') $txt
  if ($pidBefore) { Check 'dryrun names the real napcat pid (needs no elevation)' ($txt -like ('*' + $pidBefore + '*')) $txt }
  Check 'dryrun pid list is not empty (2026-10-25 bug: CommandLine match found 0)' ($txt -notmatch 'would kill pids \[\]') $txt
  Check 'no relaunch happened (45s wait skipped)' ($txt -notlike '*napcat relaunched*') $txt
}
finally {
  if (Test-Path $probeBak) { Move-Item $probeBak $probe -Force }
  if ($movedLaunch -and (Test-Path "$launchStamp.bak-inject")) { Rename-Item "$launchStamp.bak-inject" $launchStamp -Force }
  if ($movedRestart) { Set-Content $restartStamp -Value (Get-Date -Format o) -Encoding utf8 }
  Add-Content -LiteralPath $log -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  [INJECT-TEST] the UNHEALTHY/DRYRUN lines above came from a fake probe (test-selfheal-inject.ps1); napcat was NOT touched, this is not a real incident') -Encoding utf8
}

$pidAfter = (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
Check 'napcat untouched (same pid on 3001)' ($pidBefore -eq $pidAfter) "before=$pidBefore after=$pidAfter"

$node = 'C:\Users\33848\AppData\Local\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v24.19.0-win-x64\node.exe'
$real = (& $node $probe 2>$null | ConvertFrom-Json)
Check 'real probe restored and healthy' ($real.ok -and $real.online -and (-not $real.halfLogin) -and $real.nickname) ($real | ConvertTo-Json -Compress)

if ($fails -eq 0) { 'ALL PASS' } else { "FAILED: $fails"; exit 1 }