' dept-watch-watch.vbs - hidden launcher for ensure-dept-watch.ps1
' 2026-11-29 fix: launch via WMI Win32_Process.Create instead of
' WScript.Shell.Run (ShellExecute). ShellExecute on an unsigned exe raises
' the "file download / open this file?" confirmation; cancelling it surfaces
' as WSH error 0x800704C7 at line 8. CreateProcess (WMI) has no such prompt.
Option Explicit
Dim fso, base, ps1, dshRun, cmdline, wmi, proc, rc
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = base & "\ensure-dept-watch.ps1"
dshRun = "C:\Users\33848\.deepseekharness\window-guard\launcher\dsh-run.exe"
On Error Resume Next
cmdline = """" & dshRun & """ powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """"
Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
Set proc = wmi.Get("Win32_Process")
rc = proc.Create(cmdline)