# DeepSea Hyper-V runner (p3a-vm-infra design.md decision 2).
#
# Fixed entry point started by manager/src/hyperv/powershell.ts:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File runner.ps1 [-ModulePath <psm1>]
# - stdin: one UTF-8 JSON object {"op": "<name>", "params": {...}}.
# - The op and every parameter are checked against rules.json (generated from manager/src/hyperv/validate.ts)
#   BEFORE the module is imported. On failure nothing from the module is loaded or called.
# - Then Import-Module <ModulePath> (default: DeepSeaHyperV.psm1 next to this file) and
#   Invoke-DeepSeaHyperVOp -Op <op> -Params <object>.
# - The last line of stdout is {"ok":true,"result":...} or {"ok":false,"error":{"code","message","param"?}}.
# Parameters are data only: nothing here builds a command string or calls Invoke-Expression.
# This file is ASCII only: Windows PowerShell 5.1 reads BOM-less files in the ANSI code page.
param([string]$ModulePath = '')

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 3

$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8

function Write-Result([object]$Value) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $Value -Compress -Depth 20))
  [Console]::Out.Flush()
}

function Write-Failure([string]$Code, [string]$Message, [string]$Param = '') {
  $err = [ordered]@{ code = $Code; message = $Message }
  if ($Param -ne '') { $err.param = $Param }
  Write-Result ([ordered]@{ ok = $false; error = $err })
}

class DeepSeaParamException : System.Exception {
  [string]$Param
  DeepSeaParamException([string]$param, [string]$message) : base($message) { $this.Param = $param }
}

function Test-FullMatch([string]$Pattern, [string]$Value) {
  # [regex]::Match is case sensitive; require the match to cover the whole string
  # (in .NET, '$' also matches before a trailing newline).
  $m = [regex]::Match($Value, $Pattern)
  return $m.Success -and $m.Index -eq 0 -and $m.Length -eq $Value.Length
}

function Test-IsInteger([object]$Value) {
  return ($Value -is [int]) -or ($Value -is [long])
}

function Test-PathValue([object]$Value, [object]$PathRules) {
  if (-not ($Value -is [string])) { return $false }
  if (-not (Test-FullMatch $PathRules.pattern $Value)) { return $false }
  if ([regex]::IsMatch($Value, $PathRules.dotSegment)) { return $false }
  return $true
}

function Test-Rule([object]$Rule, [object]$Value, [object]$PathRules) {
  switch ($Rule.type) {
    'string' { return ($Value -is [string]) -and (Test-FullMatch $Rule.pattern $Value) }
    'int' {
      if (-not (Test-IsInteger $Value)) { return $false }
      if ($Value -lt $Rule.min -or $Value -gt $Rule.max) { return $false }
      if ($null -ne $Rule.PSObject.Properties['even'] -and $Rule.even -and ($Value % 2) -ne 0) { return $false }
      return $true
    }
    'bool' { return $Value -is [bool] }
    'path' { return Test-PathValue $Value $PathRules }
    'optPath' { return ($Value -is [string]) -and (($Value -eq '') -or (Test-PathValue $Value $PathRules)) }
    'pathList' {
      if ($null -eq $Value) { return $false }
      if (-not ($Value -is [System.Array])) { return $false }
      if ($Value.Count -gt $Rule.maxItems) { return $false }
      foreach ($item in $Value) { if (-not (Test-PathValue $item $PathRules)) { return $false } }
      return $true
    }
    default { return $false }
  }
}

# Returns the op name; throws DeepSeaParamException when anything is off.
function Test-Request([object]$Request, [object]$Rules) {
  if (-not ($Request -is [System.Management.Automation.PSCustomObject])) { throw [DeepSeaParamException]::new('request', 'request must be a JSON object') }
  $names = @($Request.PSObject.Properties | ForEach-Object { $_.Name })
  foreach ($n in $names) { if ($n -ne 'op' -and $n -ne 'params') { throw [DeepSeaParamException]::new('request', 'unknown request field') } }
  $opProp = $Request.PSObject.Properties['op']
  if ($null -eq $opProp -or -not ($opProp.Value -is [string])) { throw [DeepSeaParamException]::new('op', 'op must be a string') }
  $op = $opProp.Value
  $spec = $Rules.ops.PSObject.Properties[$op]
  if ($null -eq $spec -or -not (Test-FullMatch '^[A-Za-z]{1,40}$' $op)) { throw [DeepSeaParamException]::new('op', 'unknown operation') }
  $paramsProp = $Request.PSObject.Properties['params']
  if ($null -eq $paramsProp -or -not ($paramsProp.Value -is [System.Management.Automation.PSCustomObject])) {
    throw [DeepSeaParamException]::new('params', 'params must be an object')
  }
  $params = $paramsProp.Value
  foreach ($p in $params.PSObject.Properties) {
    if ($null -eq $spec.Value.PSObject.Properties[$p.Name]) { throw [DeepSeaParamException]::new($p.Name, 'unknown parameter') }
  }
  foreach ($s in $spec.Value.PSObject.Properties) {
    $p = $params.PSObject.Properties[$s.Name]
    if ($null -eq $p) { throw [DeepSeaParamException]::new($s.Name, 'missing') }
    $rule = $Rules.rules.PSObject.Properties[$s.Value]
    if ($null -eq $rule) { throw [DeepSeaParamException]::new($s.Name, 'no such rule') }
    if (-not (Test-Rule $rule.Value $p.Value $Rules.path)) { throw [DeepSeaParamException]::new($s.Name, ('does not match rule ' + $s.Value)) }
  }
  return $op
}

function Get-ErrorCode([System.Management.Automation.ErrorRecord]$Record) {
  $e = $Record.Exception
  while ($null -ne $e) {
    if ($e.Data.Contains('DeepSeaCode')) { return [string]$e.Data['DeepSeaCode'] }
    if ($e -is [System.UnauthorizedAccessException]) { return 'permission' }
    if ($e.HResult -eq -2147024891) { return 'permission' } # E_ACCESSDENIED
    $e = $e.InnerException
  }
  if ($Record.CategoryInfo.Category -eq 'PermissionDenied') { return 'permission' }
  return 'hyperv'
}

$exitCode = 1
try {
  $stdin = [Console]::OpenStandardInput()
  $ms = New-Object System.IO.MemoryStream
  $stdin.CopyTo($ms)
  $raw = $utf8.GetString($ms.ToArray())

  $rulesPath = Join-Path $PSScriptRoot 'rules.json'
  $rules = [System.IO.File]::ReadAllText($rulesPath, $utf8) | ConvertFrom-Json

  try {
    $request = $raw | ConvertFrom-Json
  } catch {
    throw [DeepSeaParamException]::new('request', 'stdin is not valid JSON')
  }
  $op = Test-Request $request $rules

  if ($ModulePath -eq '') { $ModulePath = Join-Path $PSScriptRoot 'DeepSeaHyperV.psm1' }
  Import-Module -Name ([System.IO.Path]::GetFullPath($ModulePath)) -Force -DisableNameChecking
  $result = Invoke-DeepSeaHyperVOp -Op $op -Params $request.params
  Write-Result ([ordered]@{ ok = $true; result = $result })
  $exitCode = 0
} catch [DeepSeaParamException] {
  Write-Failure 'bad_param' $_.Exception.Message $_.Exception.Param
} catch {
  Write-Failure (Get-ErrorCode $_) $_.Exception.Message
}
exit $exitCode
