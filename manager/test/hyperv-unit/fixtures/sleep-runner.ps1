# Test runner for powershell.int.test.ts: writes its own PID to params.pidFile, then sleeps.
# ASCII only (Windows PowerShell 5.1 reads BOM-less files in the ANSI code page).
$stdin = [Console]::OpenStandardInput()
$ms = New-Object System.IO.MemoryStream
$stdin.CopyTo($ms)
$req = [System.Text.Encoding]::UTF8.GetString($ms.ToArray()) | ConvertFrom-Json
# Write to a temp file, then rename: the test treats "the file exists" as the signal and must never read it half-written.
$tmp = $req.params.pidFile + '.tmp'
[System.IO.File]::WriteAllText($tmp, [string]$PID)
[System.IO.File]::Move($tmp, $req.params.pidFile)
Start-Sleep -Seconds 60
[Console]::Out.WriteLine('{"ok":true,"result":"late"}')
