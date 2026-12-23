# Negative sample for powershell-files.int.test.ts: every line below must be flagged. Never run.
param([string]$Name, [string]$Text)
Invoke-Expression $Text
& ("Get-" + $Name)
$sb = [scriptblock]::Create($Text)
