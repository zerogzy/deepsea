# Test helper: parses one PowerShell file with the language parser and prints one JSON line:
#   errors: parse error messages
#   dynamic: text of every command invoked with & or . whose command is not a constant string
#   evaluators: names of commands that run strings as code (Invoke-Expression and friends)
#   members: text of method calls that build script blocks from strings
# ASCII only (Windows PowerShell 5.1 reads BOM-less files in the ANSI code page).
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)

$dynamic = @()
$evaluators = @()
$bad = @('invoke-expression', 'iex', 'invoke-command', 'icm', 'add-type', 'start-process', 'saps', 'start-job', 'invoke-item', 'ii')
foreach ($c in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
  $first = $c.CommandElements[0]
  if ($c.InvocationOperator -ne 'Unknown' -and -not ($first -is [System.Management.Automation.Language.StringConstantExpressionAst])) {
    $dynamic += $first.Extent.Text
  }
  $name = $c.GetCommandName()
  if ($null -ne $name -and $bad -contains $name.ToLowerInvariant()) { $evaluators += $name }
}

$members = @()
foreach ($m in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true)) {
  $member = $m.Member.Extent.Text
  if (@('Create', 'InvokeScript', 'NewScriptBlock', 'AddScript') -contains $member) { $members += $m.Extent.Text }
}

$calls = @()
foreach ($c in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
  if ($c.GetCommandName() -eq 'Invoke-MoorBuild') {
    $last = $c.CommandElements[$c.CommandElements.Count - 1]
    $calls += ($last -is [System.Management.Automation.Language.ScriptBlockExpressionAst])
  }
}

$out = [ordered]@{
  errors = @($errors | ForEach-Object { $_.Message })
  dynamic = $dynamic
  evaluators = $evaluators
  members = $members
  buildCallsWithLiteralBlock = $calls
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Compress -Depth 5))
