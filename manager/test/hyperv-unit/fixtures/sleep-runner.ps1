# Test runner for powershell.int.test.ts: writes its own PID to params.pidFile, then sleeps.
# ASCII only (Windows PowerShell 5.1 reads BOM-less files in the ANSI code page).
$stdin = [Console]::OpenStandardInput()
$ms = New-Object System.IO.MemoryStream
$stdin.CopyTo($ms)
$req = [System.Text.Encoding]::UTF8.GetString($ms.ToArray()) | ConvertFrom-Json
[System.IO.File]::WriteAllText($req.params.pidFile, [string]$PID)
Start-Sleep -Seconds 20
[Console]::Out.WriteLine('{"ok":true,"result":"late"}')
