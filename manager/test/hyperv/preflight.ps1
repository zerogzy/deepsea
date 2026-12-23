# Read-only host checks for the Hyper-V end-to-end tests (p3a-vm-infra design.md decision 10).
# Started by preflight.ts with -File and the node.exe path as a parameter value (never as code).
# Prints one JSON line. Changes nothing: no firewall, registry or certificate store writes.
# ASCII only (Windows PowerShell 5.1 reads BOM-less files in the ANSI code page).
param([Parameter(Mandatory)][string]$Program)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($id)
$hypervAdminSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-578')
$inHyperVAdmins = $principal.IsInRole($hypervAdminSid)
$elevated = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)

$switch = @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name -ceq 'Default Switch' })
$hostAddrs = @()
$category = ''
$alias = 'vEthernet (Default Switch)'
foreach ($a in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -eq $alias })) { $hostAddrs += [string]$a.IPAddress }
$profile = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -eq $alias })
if ($profile.Count -gt 0) { $category = $profile[0].NetworkCategory.ToString() }

$rules = @()
$full = [System.IO.Path]::GetFullPath($Program)
foreach ($f in @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue)) {
  $p = [string]$f.Program
  if ($p -eq '' -or $p -eq 'Any') { continue }
  $expanded = [Environment]::ExpandEnvironmentVariables($p)
  if (-not [string]::Equals($expanded, $full, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
  foreach ($r in @(Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $f -ErrorAction SilentlyContinue)) {
    $rules += [ordered]@{
      name = [string]$r.DisplayName
      enabled = ($r.Enabled.ToString() -eq 'True')
      direction = $r.Direction.ToString()
      action = $r.Action.ToString()
      profile = $r.Profile.ToString()
    }
  }
}

$out = [ordered]@{
  inHyperVAdmins = [bool]$inHyperVAdmins
  elevated = [bool]$elevated
  defaultSwitch = ($switch.Count -gt 0)
  hostAddresses = $hostAddrs
  networkCategory = $category
  firewallRules = $rules
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Compress -Depth 5))
