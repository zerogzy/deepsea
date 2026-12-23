# Test runner: reports its own command line, its whole environment and the raw stdin text as the result.
# Used by powershell.int.test.ts (vm-provisioning: credentials stay out of command lines).
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the system code page.
param([string]$ModulePath)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$raw = [Console]::In.ReadToEnd()
$envList = @(Get-ChildItem Env: | ForEach-Object { @{ name = [string]$_.Name; value = [string]$_.Value } })
$result = @{
  commandLine = [Environment]::CommandLine
  env = $envList
  stdin = $raw
}
$line = @{ ok = $true; result = $result } | ConvertTo-Json -Compress -Depth 20
[Console]::Out.WriteLine($line)
