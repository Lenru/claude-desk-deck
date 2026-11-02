' Runs the bridge with no window; the DeskDeck logon task calls this. Output goes to deck.out.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "cmd /c node deck.mjs > deck.out 2>&1", 0, False
