# Test runner: reads stdin, copies it to stderr (stderr must never reach the error message),
# then reports a hyperv failure.
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the system code page.
param([string]$ModulePath)
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$raw = [Console]::In.ReadToEnd()
[Console]::Error.WriteLine($raw)
[Console]::Out.WriteLine('{"ok":false,"error":{"code":"hyperv","message":"simulated failure"}}')
