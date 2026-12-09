# ensure-dept-watch.ps1 - hidden guard for dept-watch.cjs
# Liveness = heartbeat fresh AND heartbeat pid is a live node process.
# Log/file freshness alone is NOT liveness.
$ErrorActionPreference = 'SilentlyContinue'
$base = Split-Path -Parent $MyInvocation.MyCommand.Path
$hbPath = Join-Path $base 'logs\dept-watch-heartbeat.json'
$lockPath = Join-Path $base 'logs\.dept-watch.guard.lock'
$runCmd = Join-Path $base 'run-dept-watch.cmd'
$nodePathFile = Join-Path $base 'node-path.txt'

function Resolve-Node {
  if (Test-Path $nodePathFile) {
    $c = (Get-Content $nodePathFile -Raw).Trim()
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { Set-Content -Path $nodePathFile -Value $cmd.Source -Encoding ASCII; return $cmd.Source }
  $g = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_*\node-v*-win-x64\node.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($g) { Set-Content -Path $nodePathFile -Value $g.FullName -Encoding ASCII; return $g.FullName }
  $pf = Get-ChildItem "C:\Program Files\nodejs\node.exe","C:\Program Files (x86)\nodejs\node.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($pf) { Set-Content -Path $nodePathFile -Value $pf.FullName -Encoding ASCII; return $pf.FullName }
  return $null
}

function Test-Alive {
  if (-not (Test-Path $hbPath)) { return $false }
  try { $hb = Get-Content $hbPath -Raw | ConvertFrom-Json } catch { return $false }
  if (-not $hb.pid) { return $false }
  $ageSec = ((Get-Date).ToUniversalTime() - ([datetime]$hb.ts).ToUniversalTime()).TotalSeconds
  if ($ageSec -gt 90) { return $false }
  $p = Get-Process -Id $hb.pid -ErrorAction SilentlyContinue
  if (-not $p) { return $false }
  if ($p.ProcessName -notmatch 'node') { return $false }
  return $true
}

$node = Resolve-Node
if (-not $node) { Write-Output "[dept-watch] node.exe not found"; exit 1 }

# ensure dirs exist (lock/heartbeat/log live here); a missing dir would make the guard lock fail
New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $base 'state') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $base 'signals') | Out-Null

$trace = Join-Path $base 'logs\ensure-trace.log'
function Trace($m){ try { Add-Content -Path $trace -Value ((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fff') + ' ' + $m) } catch {} }
Trace ('run node=' + $node)

if (Test-Alive) { Trace 'alive=1 skip'; exit 0 }

$lockOk = $false
try {
  $fs = [System.IO.File]::Open($lockPath, 'CreateNew', 'Write', 'None'); $fs.Close(); $lockOk = $true
} catch {
  if (Test-Path $lockPath) {
    $lockAge = ((Get-Date) - (Get-Item $lockPath).LastWriteTime).TotalSeconds
    if ($lockAge -gt 120) {
      Remove-Item $lockPath -Force
      try { $fs=[System.IO.File]::Open($lockPath,'CreateNew','Write','None'); $fs.Close(); $lockOk=$true } catch {}
    }
  }
}
if (-not $lockOk) { Write-Output "[dept-watch] another guard running, skip"; exit 0 }

try {
  if (Test-Alive) { exit 0 }
  New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs') | Out-Null
  # 可选：无窗口启动器（避免 console/未签名 exe 弹窗）。用 %DSH_RUN_EXE% 或同目录 dsh-run.exe；都没有则跳过 WMI fallback（procstart 是主路径）。
  $dshRun = $env:DSH_RUN_EXE
  if (-not $dshRun) { $dshRun = Join-Path $base 'dsh-run.exe' }
  $cjs = Join-Path $base 'dept-watch.cjs'
  $launched = $false; $pid2 = $null; $how = ''
  # Primary: direct CreateProcess (UseShellExecute=false -> no ShellExecute, no unsigned-exe popup),
  # hidden + detached. ensure is already job-free (created via WMI by the watch vbs), so its
  # child node is job-free too and survives after the scheduled task ends.
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $node
    $psi.Arguments = '"' + $cjs + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = 'Hidden'
    $psi.WorkingDirectory = $base
    $proc = [System.Diagnostics.Process]::Start($psi)
    $pid2 = $proc.Id; $launched = $true; $how = 'procstart'
  } catch {
    Trace ('PROCSTART EXC: ' + $_.Exception.Message)
    try {
      $cmdLine = '"' + $dshRun + '" "' + $node + '" "' + $cjs + '"'
      $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine } -ErrorAction Stop
      $pid2 = $r.ProcessId; $launched = ($r.ReturnValue -eq 0); $how = 'wmi'
    } catch { Trace ('WMI EXC: ' + $_.Exception.Message) }
  }
  Write-Output ("[dept-watch] start how=" + $how + " pid=" + $pid2 + " launched=" + $launched)
  Trace ("launch how=" + $how + " pid=" + $pid2 + " launched=" + $launched)
  Start-Sleep -Seconds 10
  if (Test-Alive) { Write-Output "[dept-watch] alive after start"; Trace 'alive=1 after start' } else { Write-Output "[dept-watch] WARN not alive after start"; Trace 'WARN alive=0 after start' }
} finally {
  Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
}
