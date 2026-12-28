' Palm auto Chinese launcher (runs the Node script hidden)
' Order: bundled node\node.exe -> node.exe beside script -> system Node.js
Option Explicit
Dim sh, fso, dir, nodeExe, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = dir & "\node\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = dir & "\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
sh.CurrentDirectory = dir
cmd = """" & nodeExe & """ """ & dir & "\palm-auto-zh.js"""
sh.Run cmd, 0, False
