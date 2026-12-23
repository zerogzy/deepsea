# Test runner: reads stdin, copies it to stderr (stderr must never reach the error message),
# then exits 0 with a last stdout line that is not JSON.
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the system code page.
param([string]$ModulePath)
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$raw = [Console]::In.ReadToEnd()
[Console]::Error.WriteLine($raw)
[Console]::Out.WriteLine('{"ok":true,"result":1}')
[Console]::Out.WriteLine('this last line is not json {')
exit 0
