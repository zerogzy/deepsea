# Negative sample for powershell-files.int.test.ts: every line below must be flagged. Never run.
param([string]$Name, [string]$Text)
Invoke-Expression $Text
& ("Get-" + $Name)
$sb = [scriptblock]::Create($Text)
powershell -Command $Text
pwsh -c $Text
cmd /c $Text
New-Module -Name deepsea-bad -ScriptBlock { }
$ExecutionContext.InvokeCommand.ExpandString($Text)
Get-VM -VMName $Name
