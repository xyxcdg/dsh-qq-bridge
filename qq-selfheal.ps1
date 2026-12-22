# qq-selfheal.ps1 - account-level self healing for the QQ bot.
# ASCII only on purpose (BOM-less UTF-8 vs GBK bug class).
# Called by qq-stack-watchdog.ps1 right after the port/heartbeat checks.
# Ports listening does NOT mean the QQ account can talk: when the account goes
# offline the OneBot ws stays up and the bridge heartbeat stays fresh, so the
# old watchdog considered everything healthy. This script probes the account
# itself (get_login_info + get_status), and when it is offline it kills the
# half-dead NapCat and relaunches it, then notifies every group and user.
# 2026-10-25: the health rule now also covers HALF-LOGIN (nickname empty) via
# qq-health.ps1; -DryRun proves the branch fires without touching NapCat.
param([switch]$DryRun)
$ErrorActionPreference = 'SilentlyContinue'
$root = 'C:\Users\33848\.deepseekharness\qq-bridge'
$log = Join-Path $root 'selfheal.log'
$restartStamp = Join-Path $root 'selfheal-restart.stamp'
$launchStamp = Join-Path $root 'watchdog-napcat.stamp'
$napcatVbs = 'C:\Users\33848\Documents\qqbot\napcat-node\napcat.vbs'
$probeJs = Join-Path $root 'qq-probe.cjs'
$notifyJs = Join-Path $root 'qq-notify-all.cjs'
$node = 'C:\Users\33848\AppData\Local\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v24.19.0-win-x64\node.exe'
# health rule lives in qq-health.ps1 (single source of truth, unit-tested)
. (Join-Path $root 'qq-health.ps1')

function Say($m) {
  $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m
  Add-Content -LiteralPath $log -Value $line -Encoding utf8
  if ((Get-Item $log).Length -gt 1MB) {
    $tail = Get-Content $log -Tail 300
    Set-Content -LiteralPath $log -Value $tail -Encoding utf8
  }
}
function Probe {
  try {
    $raw = & $node $probeJs 2>$null
    if (-not $raw) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch { return $null }
}

# grace window: NapCat was just launched, login takes ~40s - do not probe yet
if (Test-Path $launchStamp) {
  $ageMin = ((Get-Date) - (Get-Item $launchStamp).LastWriteTime).TotalMinutes
  if ($ageMin -lt 4) {
    Say ('skip probe: napcat launched ' + [int]$ageMin + ' min ago, login in progress')
    exit 0
  }
}

$hardStamp = Join-Path $root 'selfheal-hardcool.stamp'
$failFile  = Join-Path $root 'selfheal-fails.txt'
if (Test-Path $hardStamp) {
  $hm = ((Get-Date) - (Get-Item $hardStamp).LastWriteTime).TotalMinutes
  if ($hm -lt 30) {
    Say ('hard cooldown after repeated failures (' + [int]$hm + ' min < 30), skip')
    exit 0
  }
  Remove-Item -LiteralPath $hardStamp -Force
  Set-Content -LiteralPath $failFile -Value '0' -Encoding utf8
}

$p = Probe
if (Test-QqHealthy $p) {
  Say ('online ok: ' + $p.nickname + ' (' + $p.userId + ')')
  Set-Content -LiteralPath $failFile -Value '0' -Encoding utf8
  exit 0
}
$detail = if ($p) { (Get-QqHealthReason $p) + ' | ' + ($p | ConvertTo-Json -Compress) } else { 'probe returned nothing' }
Say ('ACCOUNT UNHEALTHY (offline or half-login): ' + $detail)

# 2026-10-29 network-aware guard.
# Evidence (17:45 / 17:54 incidents): the account dropped because the uplink
# (USB tether "Remote NDIS" / campus net) went away - napcat-console showed
# "登录服务已断开" x6 and later "等待网络连接... 网络已连接". Killing NapCat in
# that window cannot help (the relaunch has no network either) and it throws
# away the in-flight QuickLogin retry; the successful login at 17:59:01 happened
# on its own once the uplink returned. So: no network -> log and wait; network
# up -> give the account ~20s to recover by itself before restarting it.
function Test-QqTcp([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 4000) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $ar = $c.BeginConnect($TargetHost, $Port, $null, $null)
    if (-not $ar.AsyncWaitHandle.WaitOne($TimeoutMs)) { $c.Close(); return $false }
    $ok = $c.Connected
    $c.Close()
    return $ok
  } catch { return $false }
}
$netUp = (Test-QqTcp 'msfwifi.3g.qq.com' 443) -or (Test-QqTcp 'qq.com' 443)
if (-not $netUp) {
  Say 'NETWORK DOWN (QQ login servers unreachable) -> wait, do NOT restart NapCat'
  exit 0
}
Start-Sleep -Seconds 20
$p3 = Probe
if (Test-QqHealthy $p3) {
  Say ('recovered by itself: ' + $p3.nickname + ' (' + $p3.userId + ')')
  Set-Content -LiteralPath $failFile -Value '0' -Encoding utf8
  exit 0
}
Say 'still offline after 20s grace with network up -> restart NapCat'

# cooldown: at most one relaunch per 5 minutes
if (Test-Path $restartStamp) {
  $cool = ((Get-Date) - (Get-Item $restartStamp).LastWriteTime).TotalMinutes
  if ($cool -lt 5) {
    Say ('restart cooldown (' + [int]$cool + ' min), skip')
    exit 0
  }
}

# -DryRun: prove the rule fires (same health decision, same pids) without
# touching NapCat. Used by test-selfheal-inject.ps1 so "judgement works" and
# "it actually restarts" can be verified separately. Writes no stamp.
$targets = Get-NapcatTargets
if ($DryRun) {
  Say ('DRYRUN: would kill pids [' + ($targets -join ',') + '] and relaunch ' + $napcatVbs + '; nothing was touched')
  exit 0
}
Set-Content -LiteralPath $restartStamp -Value (Get-Date -Format o) -Encoding utf8

# kill the half-dead NapCat and every child it spawned, then relaunch.
# Pids come from port ownership (no elevation needed) + the process tree; see
# qq-health.ps1 for why CommandLine matching alone is not enough.
$killed = @()
foreach ($id in $targets) {
  $pr = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $pr) { continue }
  try { Stop-Process -Id $id -Force -ErrorAction Stop; $killed += ($id.ToString() + ':' + $pr.ProcessName) }
  catch { Say ('kill ' + $id + ' failed: ' + $_.Exception.Message) }
}
Say ('killed: ' + ($killed -join ',') + ' (targets=' + ($targets -join ',') + ')')
Start-Sleep -Seconds 3
$still = @(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)
if ($still.Count -gt 0) {
  Say ('WARN: port 3001 still owned by pid ' + ($still[0].OwningProcess) + ' after kill; aborting relaunch to avoid a second instance')
  exit 1
}
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $napcatVbs + '"') -WindowStyle Hidden
Say 'napcat relaunched, waiting 45s for login'
Start-Sleep -Seconds 45

$p2 = Probe
if (Test-QqHealthy $p2) {
  Say ('HEALED: ' + $p2.nickname + ' (' + $p2.userId + '); bridge reconnects on its own')
  Start-Sleep -Seconds 8
  $n = & $node $notifyJs '--reason=selfheal' 2>$null
  Say ('notify: ' + ($n -join ' '))
} else {
  $d2 = if ($p2) { ($p2 | ConvertTo-Json -Compress) } else { 'probe returned nothing' }
  $fails = 0
  try { $fails = [int](Get-Content -LiteralPath $failFile -Raw) } catch { $fails = 0 }
  $fails = $fails + 1
  Set-Content -LiteralPath $failFile -Value ([string]$fails) -Encoding utf8
  Say ('STILL OFFLINE after relaunch (fail #' + $fails + '): ' + $d2)
  if ($fails -ge 3) {
    Set-Content -LiteralPath $hardStamp -Value (Get-Date -Format o) -Encoding utf8
    Say 'gave up for now: 3 consecutive failures -> 30 min hard cooldown (avoid kicking each other)'
  }
}
