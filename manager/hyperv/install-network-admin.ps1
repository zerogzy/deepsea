# Creates the Private virtual switch for DeepSea VMs, nothing else (p3a-vm-infra design.md Risks, item 1).
#
# Run this once from an elevated PowerShell when the normal network install reports that the current user
# may not create virtual switches:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File manager\hyperv\install-network-admin.ps1 [-SwitchName <name>]
# The default name is the one the end-to-end tests use. The network install then reuses the existing switch.
# It does not change host adapters, IP settings or NAT: a Private switch has no host adapter.
# This file is ASCII only: Windows PowerShell 5.1 reads BOM-less files in the ANSI code page.
param([string]$SwitchName = 'deepsea-test-shared-sw')

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

# Writes the message to stderr and exits with the given code. Not Write-Error: with ErrorActionPreference Stop
# it terminates the script on the spot, so the exit code would always be 1.
function Exit-WithError([string]$Message, [int]$Code) {
  [Console]::Error.WriteLine($Message)
  exit $Code
}

# Same rule as manager/src/hyperv/validate.ts NAME_PATTERN, matched over the whole string.
$m = [regex]::Match($SwitchName, '^[a-z0-9][a-z0-9-]{0,62}$')
if (-not ($m.Success -and $m.Index -eq 0 -and $m.Length -eq $SwitchName.Length)) {
  Exit-WithError 'SwitchName must be 1-63 characters: lowercase letters, digits and -, not starting with -' 2
}

$principal = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Exit-WithError 'Run this script from an elevated (Administrator) PowerShell.' 3
}

$existing = @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name -ceq $SwitchName })
if ($existing.Count -gt 0) {
  if ($existing[0].SwitchType.ToString() -ne 'Private') {
    Exit-WithError ('A switch with this name exists and is not Private: ' + $existing[0].SwitchType.ToString()) 4
  }
  Write-Output ('Private switch already exists: ' + $SwitchName)
  exit 0
}

Hyper-V\New-VMSwitch -Name $SwitchName -SwitchType Private | Out-Null
Write-Output ('Created Private switch: ' + $SwitchName)
exit 0
