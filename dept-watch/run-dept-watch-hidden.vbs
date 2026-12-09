' Hidden launcher (wscript style 0) so no console window ever paints.
Dim fso, sh, base, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
cmd  = base & "\run-dept-watch.cmd"
sh.Run "cmd.exe /c """ & cmd & """", 0, False