# Test module standing in for DeepSeaHyperV.psm1: records each call to Invoke-DeepSeaHyperVOp
# by appending a line to calls.log next to the module, and calls no Hyper-V command.
# The test copies this file into a temp dir first, so calls.log lands in that temp dir.
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less files in the system code page.
function Invoke-DeepSeaHyperVOp {
  param(
    [Parameter(Mandatory = $true)][string]$Op,
    [Parameter(Mandatory = $true)]$Params
  )
  $file = Join-Path $PSScriptRoot 'calls.log'
  Add-Content -LiteralPath $file -Value $Op -Encoding ASCII
  return @{ recorded = $Op }
}

Export-ModuleMember -Function Invoke-DeepSeaHyperVOp
