$ErrorActionPreference = "Stop"
$dw = "C:\Users\33848\.deepseekharness\qq-bridge\dept-watch"
$vbs = Join-Path $dw "dept-watch-watch.vbs"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ('"' + $vbs + '"')
$t1 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName "DSH-DeptWatch" -Action $action -Trigger @($t1,$t2) -Settings $settings -Description "dept-watch hidden guard (logon + every 5 min)" -Force | Out-Null
$t = Get-ScheduledTask -TaskName "DSH-DeptWatch"
Write-Output ("registered state=" + $t.State)
