Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetAbsolutePathName(scriptDir & "\..")
agentEntry = fso.BuildPath(projectRoot, "agent\index.mjs")
cmd = """C:\Program Files\nodejs\node.exe"" """ & agentEntry & """ start"
CreateObject("WScript.Shell").Run cmd, 0, True
