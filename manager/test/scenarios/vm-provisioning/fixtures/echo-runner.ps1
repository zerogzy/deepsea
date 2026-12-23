# Test runner: echoes the received params back as the result. No validation.
# Used by powershell.int.test.ts (vm-provisioning: special characters arrive unchanged).
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the system code page.
param([string]$ModulePath)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$raw = [Console]::In.ReadToEnd()
$req = $raw | ConvertFrom-Json
$line = @{ ok = $true; result = $req.params } | ConvertTo-Json -Compress -Depth 20
[Console]::Out.WriteLine($line)
