' dept-watch-watch.vbs - hidden launcher for ensure-dept-watch.ps1
' launch via WMI Win32_Process.Create instead of WScript.Shell.Run (ShellExecute).
' ShellExecute on an unsigned exe raises the "open this file?" confirmation;
' CreateProcess (WMI) has no such prompt.
' dshRun = 可选的无窗口启动器（放同目录或 PATH，或用 %DSH_RUN_EXE% 环境变量覆盖）。
Option Explicit
Dim fso, base, ps1, sh, dshRun, cmdline, wmi, proc, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = base & "\ensure-dept-watch.ps1"
dshRun = sh.ExpandEnvironmentStrings("%DSH_RUN_EXE%")
If dshRun = "%DSH_RUN_EXE%" Then dshRun = "dsh-run.exe"
On Error Resume Next
cmdline = """" & dshRun & """ powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """"
Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
Set proc = wmi.Get("Win32_Process")
rc = proc.Create(cmdline)
